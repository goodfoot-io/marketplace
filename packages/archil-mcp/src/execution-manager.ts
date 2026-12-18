/**
 * Execution manager.
 *
 * Owns every admitted execution independently of the request that started or
 * observes it. Routing is fixed at admission: a budget of at most 1800 seconds
 * runs as a streamed serverless execution, with or without input or a
 * terminal; a longer budget gets one fresh dedicated sandbox, retired after
 * the command. Observation never owns execution: cancelling a read or losing a
 * response never stops a command — only `terminate_process`, a deadline or
 * shutdown does.
 *
 * Three facts stay separate in every record: the command's outcome, whether
 * its output is closed, and whether its resources and shared-disk writes are
 * finalized (cleanup, durability). Nothing is reported confirmed without
 * provider evidence.
 *
 * @summary Execution lifecycle owner: routing, admission, deadlines, termination, retirement and durability
 */

import { createHash, randomBytes } from "node:crypto";
import {
  asProviderError,
  conflictRequesterClientId,
  type DedicatedBackend,
  type DedicatedSandbox,
  type Delegation,
  type DelegationBackend,
  type LaunchSpec,
  type ProviderError,
  type RemoteExit,
  type RemoteProcess,
  type SandboxSnapshot,
  type ServerlessBackend,
} from "./adapters/types.js";
import {
  CHECKOUT_QUEUE_MS,
  type CheckoutHolder,
  delegationWorkspacePath,
  type HolderReport,
  isDiskRootDelegation,
  normalizeCheckoutPaths,
  overlaps,
  renderHolders,
  requestedPathsText,
} from "./checkout.js";
import {
  CHECKOUTS_SHOWN,
  CheckoutReleaseMonitor,
  inheritedDescriptor,
  intentReleaseCheckUntil,
  monitoredAfterRestart,
  OUTCOME_RETRY_MS,
  RELEASE_WINDOW_MS,
  type ReleaseDescriptor,
  type ReleaseReason,
  type ReleaseSettlement,
  type ReleaseTiming,
} from "./checkout-release.js";
import { type ImageSelection, type Limits, WORKSPACE_ROOT } from "./config.js";
import type {
  CheckoutHold,
  CheckoutListing,
  ExecInput,
  ListedCheckoutHolder,
  ListInput,
  ReadInput,
  SERVER_LIMIT_NAMES,
  TerminateInput,
  WriteInput,
} from "./contracts.js";
import {
  type DelegationReleaseResult,
  delegationDisplayPath,
  delegationState,
  releaseOrphanedDelegations,
} from "./delegation-cleanup.js";
import { boundErrorDetail, DomainError, ERROR_DETAIL_BYTES, errorMessage } from "./errors.js";
import { editDistance, type HandleCandidate, type HandleMatch, resolveHandleReference } from "./execution-handles.js";
import {
  EARLIER_INSTANCE_EXIT_REASON,
  type ExecutionRegistry,
  type PersistedDurability,
  type PersistedExecution,
} from "./execution-registry.js";
import type { ExitStatus, ExitStatusStore } from "./exit-status.js";
import { decodeContent } from "./files.js";
import type { Logger } from "./logging.js";
import { cleanTerminalText } from "./output/terminal.js";
import type {
  OutputEvent,
  OutputLoss,
  OutputStream,
  Transcript,
  TranscriptPage,
  TranscriptSpool,
} from "./output/transcript.js";
import type { LedgerDelegation, LedgerEntry, LedgerIntentOptions, LedgerRelease } from "./ownership-store.js";
import { renderListingEntry, renderListingHeader } from "./response-text.js";
import { resultBytes as renderedBytes, textBytes } from "./result-budget.js";
import {
  BOOTSTRAP_ENV_BYTES,
  BOOTSTRAP_ENV_NAME,
  buildBootstrap,
  PATH_OVERRIDE_RECOVERY,
  PATH_OVERRIDE_REFUSAL,
} from "./runtime.js";
import { ContinuationStore, type TokenCodec } from "./tokens.js";

/** How long retirement waits for a deleting sandbox to disappear. */
const DELETION_CONFIRMATION_MS = 30_000;
/** Provider minimum for a sandbox maximum TTL. */
const SANDBOX_MIN_TTL_SECONDS = 60;
/** Provider ceiling for a paid sandbox session. */
const SANDBOX_MAX_TTL_SECONDS = 86_400;
/** Extra sandbox lifetime beyond the command deadline for clean stop and deletion. */
const SANDBOX_CLEANUP_MARGIN_SECONDS = 120;
const OPERATION_TOMBSTONES = 1024;
const RECONCILE_INTERVAL_MS = 30_000;
const KILL_SETTLE_MS = 5_000;
/** How long past its deadline an `unknown` execution is still probed for an exit-status file. */
const EVIDENCE_GRACE_MS = 60_000;
/** Shortest interval between two probes of one execution's exit-status file. */
const EVIDENCE_PROBE_INTERVAL_MS = 5_000;
/** Longest a call waits for exit-status probes before it answers; one budget covers a whole listing. */
const EVIDENCE_BUDGET_MS = 2_000;
/** What a record read from the registry says about cleanup, which its own instance's ledger owns. */
const GHOST_CLEANUP_DETAIL = "Cleanup belongs to the server instance that ran the execution.";
/** What a record read from the registry says about durability, whose detail is not persisted. */
const GHOST_DURABILITY_DETAIL = "Recorded by the server instance that ran the execution; its detail was not kept.";
/** How often stale exit-status files of every instance are swept from the disk. */
const EXIT_STATUS_SWEEP_INTERVAL_MS = 3_600_000;
/** How long a finished task's record stays pinned past its last status answer. */
const TASK_PIN_WINDOW_MS = 600_000;
/** Most tasks outstanding at once. */
const TASK_LIMIT = 64;
const SERVERLESS_OVERDUE_MS = 30_000;
const WRITE_ACK_WAIT_MS = 5_000;
/** How long output must stay quiet before a read that has seen new output returns it. */
const OUTPUT_QUIET_MS = 1_000;
/** How long an execution may stay `starting` before results report `startingForSeconds`. */
const SLOW_START_HINT_MS = 30_000;
/** How long exec_command with input or a terminal waits for the program's first output. */
const INTERACTIVE_WAIT_SECONDS = 1;
const REATTACH_ATTEMPTS = 3;
/** Longest wait for the delegation listing that explains a checkout conflict. */
const CONFLICT_LISTING_MS = 3_000;
/** Longest wait for the disk checks that name a missing checkout path. */
const MISSING_PATH_PROBE_MS = 3_000;
/** What a caller whose checkout path is missing does next; only actions some tool performs. */
const MISSING_CHECKOUT_RECOVERY =
  "Create it in an earlier call (for example write_file on a file inside it, or a command without that checkout), then start again.";
/** How long after its deadline a serverless execution with an unknown outcome keeps its slot. */
const UNKNOWN_SLOT_GRACE_MS = 60_000;
/** Most slot holders a capacity refusal names in its message, and lists in its context. */
const CAPACITY_HOLDERS_SHOWN = 3;
const CAPACITY_HOLDERS_LISTED = 5;
/** Most blocking checkouts, and most holders, one conflict message names. */
const CONFLICT_BLOCKERS_SHOWN = 5;
/** What a command start blocked by another checkout can do; only actions some tool performs. */
const CHECKOUT_CONFLICT_RECOVERY =
  "Retry after the holder finishes, pass a longer checkoutWaitSeconds to queue behind it, or check out paths that avoid it.";
/**
 * What each tool that takes an output cursor tells a caller whose cursor is unusable. Restarting
 * from the earliest retained output would replay it all, so each points at the latest cursor.
 */
const CURSOR_INVALID_RECOVERY = {
  read: "Pass the cursor from the latest result for this execution (on its first line, or next on its Page: line when verbose), or read with from.",
  write:
    "The input was not sent. Retry with the cursor from the latest result for this execution (on its first line, or next on its Page: line when verbose), or omit cursor.",
  terminate:
    "The stop was not requested. Retry with the cursor from the latest result for this execution (on its first line, or next on its Page: line when verbose), or with from.",
} as const;
/**
 * The same, when the error carries `lastCursor`: the cursor at the newest output, which an
 * execution of this instance always has. It skips output the caller has not yet seen.
 */
const CURSOR_INVALID_LAST_RECOVERY = {
  read: "Continue with lastCursor from this error, which reads from the newest output and skips anything not yet seen; or pass the cursor from the latest result for this execution (on its first line, or next on its Page: line when verbose), or read with from.",
  write:
    "The input was not sent. Retry with lastCursor from this error, the newest output position, or with the cursor from the latest result for this execution (on its first line, or next on its Page: line when verbose), or omit cursor.",
  terminate:
    "The stop was not requested. Retry with lastCursor from this error, the newest output position, or with the cursor from the latest result for this execution (on its first line, or next on its Page: line when verbose), or with from.",
} as const;
/** Reserve for a continuation token when sizing a page; sealed tokens are much shorter. */
const TOKEN_PLACEHOLDER = "x".repeat(256);
/** The exit code Archil reports for a command that a signal ended. */
const SIGNALLED_EXIT_CODE = -1;
/** Added to a signal reason when the command's text runs kill, pkill or killall. */
const SELF_KILL_HINT = " (the command ran kill, pkill or killall, which may have stopped its own shell)";
/*
 * Signal reasons are single clauses with no semicolon and no closing period:
 * a status line joins its state facts with "; ", so either would blur where
 * the reason ends.
 */
/**
 * What a result says about that exit code, since the provider gives no reason
 * of its own.
 *
 * @param killedSelf - The command's text runs kill, pkill or killall
 * @returns The exit reason for a command Archil reports as exit code -1
 */
export function signalledExitReason(killedSelf: boolean): string {
  const reason = "A signal ended the command, and Archil reports this as exit code -1 without naming the signal";
  return killedSelf ? `${reason}${SELF_KILL_HINT}` : reason;
}
/**
 * Linux signals whose default action ends the process, by number. x86-64 and
 * arm64 share this numbering; the host's `os.constants` follows the host OS,
 * not the guest, so it is not used. SIGCHLD, SIGCONT, SIGSTOP, SIGTSTP,
 * SIGTTIN, SIGTTOU, SIGURG and SIGWINCH are left out: by default they are
 * ignored or stop the process, so a status of 128 plus their number is an
 * ordinary exit code, not a kill.
 */
const TERMINATING_SIGNALS: ReadonlyMap<number, string> = new Map([
  [1, "SIGHUP"],
  [2, "SIGINT"],
  [3, "SIGQUIT"],
  [4, "SIGILL"],
  [5, "SIGTRAP"],
  [6, "SIGABRT"],
  [7, "SIGBUS"],
  [8, "SIGFPE"],
  [9, "SIGKILL"],
  [10, "SIGUSR1"],
  [11, "SIGSEGV"],
  [12, "SIGUSR2"],
  [13, "SIGPIPE"],
  [14, "SIGALRM"],
  [15, "SIGTERM"],
  [16, "SIGSTKFLT"],
  [24, "SIGXCPU"],
  [25, "SIGXFSZ"],
  [26, "SIGVTALRM"],
  [27, "SIGPROF"],
  [29, "SIGIO"],
  [30, "SIGPWR"],
  [31, "SIGSYS"],
]);
/** Status Bash gives a command a signal ended: 128 plus the signal number. */
const SIGNAL_STATUS_BASE = 128;
/**
 * The terminating signal behind an exit status of 128+N, as Bash reports a
 * command that signal N ended.
 *
 * @param code - The command's exit code, or null when there is none
 * @returns The signal's name, or null when the code names no terminating Linux signal
 */
export function signalNameOf(code: number | null): string | null {
  if (code === null || !Number.isInteger(code)) return null;
  return TERMINATING_SIGNALS.get(code - SIGNAL_STATUS_BASE) ?? null;
}
/**
 * Name the signal behind an exit status of 128+N.
 *
 * @param code - The command's exit code
 * @param killedSelf - The command's text runs kill, pkill or killall
 * @returns The exit reason naming the signal, or null when the code names no terminating Linux signal
 */
export function signalExitReason(code: number, killedSelf = false): string | null {
  const name = signalNameOf(code);
  if (name === null) return null;
  const reason = `Killed by ${name} (signal ${String(code - SIGNAL_STATUS_BASE)}), reported as exit code ${String(code)}`;
  // SIGPIPE comes from a reader closing, not from a kill, so it never gets the self-kill hint.
  if (name === "SIGPIPE")
    return `${reason}: a pipeline stage wrote after its reader, such as head, closed, and pipefail makes that the pipeline's status`;
  return killedSelf ? `${reason}${SELF_KILL_HINT}` : reason;
}
/**
 * A deliberately broad heuristic for a command that may signal its own shell:
 * kill, pkill or killall as a whole shell word anywhere in the source,
 * optionally path-qualified (`/bin/kill`) or backslash-escaped (`\kill`).
 * It cannot tell `xargs kill` or `timeout 5 pkill` from `echo kill`, and it
 * errs toward matching: the hint it enables is hedged ("may have") and shows
 * only on a signal death, so a missed kill costs more than a false one.
 * `killall5`, `skill`, `kill-port`, `my-kill` and `--kill` are other words.
 */
const SENDS_SIGNALS = /(?:^|[\s;&|(){}`])\\?(?:[^\s;&|(){}`]*\/)?(?:kill|pkill|killall)(?=[\s;&|)]|$)/u;
const HEAD_BYTES = 512;
/** Largest tail preview an ended run's first page carries. */
export const TAIL_MAX_BYTES = 8192;
/** Smallest tail preview worth carrying; a page whose quarter is smaller carries none. */
export const TAIL_MIN_BYTES = 256;
/** How much of the end of a command's error output is kept to look for Archil's commit notice. */
const ERROR_TAIL_BYTES = 2048;
/**
 * The line Archil ends a serverless command's stderr with when committing the
 * command's writes failed. Archil's serverless execution documentation
 * (Limits) says: "When a command finishes, its writes to the mounted disk are
 * committed before the response returns. If committing fails, the command's
 * exit code is non-zero and stderr says `archil: command output may not have
 * been durably committed`." Serverless durability rests on that guarantee.
 */
export const COMMIT_FAILURE_NOTICE = "archil: command output may not have been durably committed";
/**
 * How Archil ends a stream it cut at its 4 MiB output limit ("Output past
 * 4 MiB on a stream is dropped, and the stream ends with `[output truncated]`").
 */
const OUTPUT_TRUNCATED_NOTICE = "[output truncated]";

export type ExecutionStatus = "starting" | "running" | "exited" | "failedToStart" | "unknown";
export type StopReason = "user" | "timeout" | "shutdown" | "interrupted";
type CleanupStatus = "notRequired" | "notRequested" | "inProgress" | "confirmed" | "unverified" | "failed";
type DurabilityStatus = PersistedDurability;
type DeliveryStatus = "queued" | "handedOff" | "failed" | "indeterminate";
/**
 * Whether a stop reached the command: `delivered` when the provider accepted
 * the kill or the environment was retired, `failed` when sending it failed,
 * `notDelivered` when there was no live connection to send it on.
 */
type StopDelivery = "delivered" | "notDelivered" | "failed";

interface WriteRecord {
  writeId: string;
  bytes: Uint8Array;
  closeStdin: boolean;
  fingerprint: string;
  deliveryStatus: DeliveryStatus;
  detail: string;
  settled: boolean;
}

/** The page options a task's completed result is read with: those of the call that created the task. */
export interface TaskPage {
  maxOutputBytes: number;
  raw: boolean;
  verbose: boolean;
}

/** What `execCommandOrTask` answers: today's inline result, or the execution now followed as a task. */
export type ExecOutcome = { kind: "result"; result: Record<string, unknown> } | { kind: "task"; executionId: string };

/** A task as the Tasks extension reports it, derived from its execution record on every read. */
export interface TaskView {
  executionId: string;
  status: "working" | "completed" | "cancelled";
  /** Epoch milliseconds the task was bound. */
  createdAt: number;
  /** Epoch milliseconds of the latest change: the record's, the verdict's or the delivery's. */
  lastUpdatedAt: number;
  /**
   * Retention from `createdAt`, in milliseconds: the last promise sent, or,
   * once the finished task has been delivered, `deliveredAt − createdAt`.
   */
  ttlMs: number;
  page: TaskPage;
  /** The record's compact state, for the status line. */
  state: Record<string, unknown>;
}

/**
 * A task's own facts, kept on its execution record. Status and result are
 * never stored: they are derived from the record on every read.
 */
interface TaskBinding {
  createdAt: number;
  page: TaskPage;
  /** A cancel arrived while the verdict was still open. */
  cancelRequested: boolean;
  /** The verdict, frozen at the record's first resting state; null while working. */
  terminal: "completed" | "cancelled" | null;
  terminalAt: number | null;
  /** The record is retained until at least this time, as the last `ttlMs` sent promised. */
  promisedUntil: number;
  deliveredAt: number | null;
  /** The pin is lifted, by delivery or by the window passing; the record is ordinary again. */
  released: boolean;
}

interface ExecutionRecord {
  executionId: string;
  /** The server instance that started the execution. */
  serverInstanceId: string;
  /**
   * Where a record read from the persisted registry came from: `adopted` from
   * an earlier instance this one adopted, `peer` from another live instance,
   * which is never written. Null for this instance's own executions. A record
   * with an origin has no output, no command text and no resources.
   */
  origin: "adopted" | "peer" | null;
  /** Server-internal 32-bit handle embedded in cursors instead of the long execution ID. */
  cursorHandle: number;
  operationId: string;
  /**
   * Whether the caller set the operationId rather than the server generating
   * one; null for a record of another instance, where it is not known.
   */
  operationIdSet: boolean | null;
  fingerprint: string;
  route: "serverless" | "dedicated";
  label: string | null;
  commandSummary: string;
  /** The command's text runs kill, pkill or killall; the text itself is not kept. */
  commandSendsSignals: boolean;
  cwd: string;
  vcpuCount: number;
  memSizeMib: number;
  timeoutSeconds: number;
  createdAt: number;
  startedAt: number | null;
  exitedAt: number | null;
  completedAt: number | null;
  deadlineAt: number;
  status: ExecutionStatus;
  stopReason: StopReason | null;
  exitCode: number | null;
  exitReason: string | null;
  startError: { code: string; message: string; missingCheckoutPath?: string } | null;
  stdinRequested: boolean;
  terminal: boolean;
  stdinClosed: boolean;
  stateVersion: number;
  transcript: Transcript;
  cleanup: { status: CleanupStatus; detail: string };
  durability: { status: DurabilityStatus; detail: string };
  slotHeld: boolean;
  writes: Map<string, WriteRecord>;
  inputQueue: WriteRecord[];
  pendingInputBytes: number;
  pumping: boolean;
  process: RemoteProcess | null;
  sandbox: DedicatedSandbox | null;
  stopRequested: StopReason | null;
  /** Whether the requested stop reached the command; null until it is sent, and for a finished execution. */
  stopDelivery: StopDelivery | null;
  /**
   * The kill sent to a serverless process, once one has been sent: resolves
   * true when the provider accepted it, false when sending it failed.
   */
  kill: Promise<boolean> | null;
  retirement: Promise<void> | null;
  processDone: Promise<void>;
  resolveProcessDone: () => void;
  head: Uint8Array;
  /** Whether early output is still held back, is user output, or is a bootstrap failure. */
  headState: "pending" | "output" | "bootstrap";
  heldOutput: { stream: OutputStream; data: Uint8Array }[];
  sentinel: string;
  cleanupSentinel: string;
  /** Canonical workspace paths this execution requested checkout for. */
  checkoutPaths: string[];
  /** Disk-root-relative checkout paths for the serverless mount. */
  checkoutRelative: string[];
  /** Each checkout path as the caller spelled it, in the order of {@link checkoutPaths}, for messages. */
  checkoutRequested: string[];
  /** Delegation IDs recorded for this execution when the provider exposed them, or observed at its start. */
  delegationIds: LedgerDelegation[];
  /** The requester `ClientIdV1(…)` a definitive start failure named, evidence of this execution's client. */
  requesterClientId: string | null;
  /** Whether Archil's listing has confirmed the checkout released; null while starting or without checkout. */
  hold: CheckoutHold | null;
  /** The ending that enrolled the checkout for release checking; null before it ended. */
  releaseReason: ReleaseReason | null;
  /** The last cleanup detail written to the ledger as a failure, so an unchanged one is not written again. */
  ledgerFailure: string | null;
  /** Whether this execution has a live ownership-ledger entry. */
  ledgerRecorded: boolean;
  /** Provider-reported status of the command process, when an exit was observed. */
  providerExitStatus: RemoteExit["status"] | null;
  /** Guest `archil checkin` failure reported by the bootstrap, if any. */
  checkinFailure: string | null;
  /** Dedicated sandbox deletion was confirmed; only delegation cleanup remains. */
  environmentDeleted: boolean;
  /** Whether the retirement's stop flushed the workspace; null until a stop has returned. */
  stopFlushed: boolean | null;
  /** The last bytes of the command's stderr (its terminal output with a terminal), where Archil reports a failed commit. */
  errorTail: Uint8Array;
  watchdog: NodeJS.Timeout | null;
  waiters: Set<() => void>;
  /** When output last arrived from the provider, or 0 before any has. */
  lastOutputAt: number;
  /**
   * When the server last heard from the execution, in epoch milliseconds:
   * acceptance, then output, the start, the exit frame, an accepted kill, an
   * acknowledged input or a dedicated reattach. An `unknown` record's elapsed
   * time stops here.
   */
  lastContactAt: number;
  /** When the record last changed state, in epoch milliseconds. */
  changedAt: number;
  /** The task following this execution, or null when none was returned. */
  task: TaskBinding | null;
  /** When the exit-status file was last looked for, in epoch milliseconds; 0 before the first probe. */
  evidenceProbedAt: number;
  /** The probe in flight, shared by concurrent callers; null when none is. */
  evidenceProbe: Promise<void> | null;
}

/** Which part of the output a result carries and in what form. */
interface PageRequest {
  /** Transcript position the page starts at; ignored for a tail read. */
  position: number;
  /** Read the last `maxOutputBytes` of retained output instead of reading from `position`. */
  tail: boolean;
  /**
   * Report the retained bytes before the page as `skippedBytes`, as a tail
   * read does; set for a `read_process` call that named no position.
   */
  reportSkipped: boolean;
  maxOutputBytes: number;
  /** Return output exactly as received instead of cleaned. */
  raw: boolean;
  /** Return the full record instead of the compact one. */
  verbose: boolean;
  /** The wait limit that applied to the call, reported in verbose results. */
  effectiveWait: number;
  /** When the call building this page began, in epoch milliseconds; compact results report the wait since. */
  calledAt: number;
  /** Report the run's resources and operationId, as the first result a caller gets for a run does. */
  runFacts: boolean;
  /**
   * Whether an ended run's first page may carry the end of its output as a
   * tail preview; false for write_stdin, whose page answers one input.
   */
  tailPreview: boolean;
  /** Whether the page starts at a cursor the caller passed. */
  viaCursor: boolean;
  /**
   * Where a tail preview begins that the caller's cursor says it has already
   * seen; undefined when the cursor carries no such mark or none was passed.
   */
  tailShownFrom: number | undefined;
}

/** Where a response's output page begins, captured when the call starts. */
interface PageOrigin {
  /** Transcript position the page starts at. */
  position: number;
  /** Output must pass this position before the wait for new output ends. */
  wakeAt: number;
  /** The transcript's removal count when `position` was taken, so later removals can be accounted for. */
  removals: number;
}

/** Options the MCP tools do not expose, for the local shell. */
export interface ReadOptions {
  /**
   * Return once new output exists instead of collecting until the output is
   * quiet, so the shell can stream output while it arrives.
   */
  returnOnFirstOutput?: boolean;
  /**
   * Report the run's resources and operationId, for a reader whose result is
   * the first one its caller sees for the run, such as a completed task.
   */
  runFacts?: boolean;
}

export interface ManagerConfig {
  /** The configured workspace disk, which every sandbox must mount. */
  diskId: string;
  workdir: string;
  toolsDir: string;
  /** Configured PATH entries for commands; undefined keeps the default PATH. */
  path?: readonly string[];
  /** Variables set for every command beneath the command's own env; undefined sets none. */
  commandEnv?: Readonly<Record<string, string>>;
  /** The account commands run as instead of root; undefined runs them as root. */
  commandUser?: { uid: number; gid: number };
  image: ImageSelection;
  vcpuCount: number;
  memSizeMib: number;
  timeoutSeconds: number;
  maxConcurrentExecutions: number;
  maxWaitSeconds: number;
  limits: Limits;
}

export interface OwnershipLedger {
  readonly ownerId: string;
  recordIntent(executionId: string, deadlineAt: string, options?: LedgerIntentOptions): void;
  recordSandbox(executionId: string, sandboxId: string): void;
  recordDelegations?(executionId: string, delegations: readonly LedgerDelegation[]): void;
  /** Persist release-monitor evidence and deadline; as `OwnershipStore.recordRelease` does. */
  recordRelease?(executionId: string, release: LedgerRelease): void;
  recordRetiring(executionId: string): void;
  recordCleanupFailure(executionId: string, reason: string): void;
  remove(executionId: string): void;
}

export interface ManagerDependencies {
  config: ManagerConfig;
  serverless: ServerlessBackend;
  dedicated: DedicatedBackend;
  /** Host-side delegation listing and revocation for checkout cleanup fallback. */
  delegations?: DelegationBackend;
  ownership: OwnershipLedger;
  /**
   * Reads the exit-status files the bootstrap leaves, the only evidence that
   * settles an `unknown` execution. Without it such an execution stays unknown.
   */
  exitStatus?: ExitStatusStore;
  /**
   * The persisted registry: this instance's executions are written to it,
   * and the records of earlier and other live instances are read from it.
   */
  registry?: ExecutionRegistry;
  spool: TranscriptSpool;
  codec: TokenCodec;
  logger: Logger;
  instanceId: string;
  /**
   * Longest wait between sandbox state polls while provisioning or deleting.
   * Polls start at {@link INITIAL_POLL_MS} and double up to this ceiling.
   */
  pollIntervalMs?: number;
  /**
   * How long past its expected end a serverless execution may stay silent
   * before the server gives up on it. Defaults to 30 seconds.
   */
  serverlessOverdueMs?: number;
  /**
   * How long a killed command is given to report its end before the server
   * falls back to stopping its environment or giving up. Defaults to 5 seconds.
   */
  killSettleMs?: number;
  /**
   * How long output must stay quiet before a read that has seen new output
   * returns. Defaults to 1 second.
   */
  outputQuietMs?: number;
  /**
   * Settles when the ledger left by earlier runs has been reconciled. New
   * executions and shutdown cleanup wait for it; it must never reject.
   */
  ready?: Promise<void>;
  /**
   * How long a finished task's record is pinned past each status answer, in
   * milliseconds; each `ttlMs` sent promises this much. Defaults to 10 minutes.
   */
  taskPinWindowMs?: number;
  /** Most tasks outstanding (working or pinned) at once; a call beyond it answers inline. Defaults to 64. */
  taskLimit?: number;
  /**
   * Ledger entries left by earlier servers. Serverless entries whose
   * `releaseCheckUntil` is still in the future are handed to the release
   * monitor with reason `restart` instead of a single startup attempt.
   */
  inheritedReleases?: readonly LedgerEntry[];
  /** Release monitor timing overrides, for tests; production uses the defaults in `checkout-release.ts`. */
  releaseTiming?: Partial<ReleaseTiming>;
  /**
   * Whether a path exists on the disk: false only when it definitely does
   * not, undefined when that could not be told. Used after a serverless
   * checkout fails to set up, to name the requested path that is missing;
   * without it no path is named.
   */
  pathExists?: (absolutePath: string) => Promise<boolean | undefined>;
}

export const OWNER_LABEL = "goodfoot-archil-mcp-owner";
/** First wait between sandbox state polls; later waits double up to the poll interval. */
export const INITIAL_POLL_MS = 100;
/**
 * Polls made at {@link INITIAL_POLL_MS} before the delay starts doubling. An
 * environment is usually ready within one to three seconds, and a state
 * request costs a few tens of milliseconds, so backing off sooner only delays
 * noticing it.
 */
export const FAST_POLLS = 20;
export const EXECUTION_LABEL = "goodfoot-archil-mcp-execution";

export class ExecutionManager {
  private readonly records = new Map<string, ExecutionRecord>();
  /** Read-only records hydrated from the registry, keyed by ID, so listing order and cursors stay stable. */
  private readonly ghosts = new Map<string, ExecutionRecord>();
  private readonly operations = new Map<string, string>();
  private readonly tombstones = new Set<string>();
  private readonly listings: ContinuationStore<number>;
  private readonly instanceTag: string;
  private readonly pollIntervalMs: number;
  private readonly serverlessOverdueMs: number;
  private readonly killSettleMs: number;
  private readonly outputQuietMs: number;
  private readonly pinWindowMs: number;
  private readonly taskLimit: number;
  private globalPendingInput = 0;
  private admitting = true;
  private reconcileTimer: NodeJS.Timeout | null = null;
  /** Confirms checkout release for every ending; null without a host delegation backend. */
  private readonly releases: CheckoutReleaseMonitor | null;
  private readonly releaseWindowMs: number;
  private sequence = 0;
  private nextCursorHandle = 1;
  /** When stale exit-status files were last swept, in epoch milliseconds; 0 before the first sweep. */
  private exitStatusSweptAt = 0;
  /** Exit-status file deletions in flight, which shutdown waits for within its grace. */
  private readonly exitStatusRemovals = new Set<Promise<void>>();

  constructor(private readonly deps: ManagerDependencies) {
    this.instanceTag = deps.instanceId.replace(/^srv-/u, "").slice(0, 12);
    this.listings = new ContinuationStore(deps.codec, deps.config.limits.continuationTokens);
    this.pollIntervalMs = deps.pollIntervalMs ?? 1000;
    this.serverlessOverdueMs = deps.serverlessOverdueMs ?? SERVERLESS_OVERDUE_MS;
    this.killSettleMs = deps.killSettleMs ?? KILL_SETTLE_MS;
    this.outputQuietMs = deps.outputQuietMs ?? OUTPUT_QUIET_MS;
    this.pinWindowMs = deps.taskPinWindowMs ?? TASK_PIN_WINDOW_MS;
    this.taskLimit = deps.taskLimit ?? TASK_LIMIT;
    deps.spool.setReclaimer(() => this.reclaimTranscript());
    this.reconcileTimer = setInterval(() => void this.reconcileUnresolved(), RECONCILE_INTERVAL_MS);
    this.reconcileTimer.unref();
    this.releaseWindowMs = deps.releaseTiming?.windowMs ?? RELEASE_WINDOW_MS;
    this.releases =
      deps.delegations === undefined
        ? null
        : new CheckoutReleaseMonitor({
            delegations: deps.delegations,
            ledger: {
              recordRelease: (executionId, release) => {
                // A dedicated entry tracks its sandbox too; its release is not carried across restarts.
                if (this.records.get(executionId)?.route === "dedicated") return;
                deps.ownership.recordRelease?.(executionId, release);
              },
              remove: (executionId) => {
                const record = this.records.get(executionId);
                // Sandbox retirement owns a dedicated entry; it is removed once the sandbox is deleted.
                if (record?.route === "dedicated") return;
                deps.ownership.remove(executionId);
                if (record !== undefined) record.ledgerRecorded = false;
              },
            },
            logger: deps.logger,
            holders: (listed) =>
              new Map([...this.attributeClients(listed)].map(([clientId, owner]) => [clientId, owner.executionId])),
            ...(deps.releaseTiming === undefined ? {} : { timing: deps.releaseTiming }),
            onChange: (executionId, hold, settlement, seen) => this.holdChanged(executionId, hold, settlement, seen),
          });
    const now = Date.now();
    for (const entry of deps.inheritedReleases ?? []) {
      const descriptor = inheritedDescriptor(entry, now);
      if (descriptor !== null) this.releases?.adopt(descriptor);
    }
  }

  get instanceId(): string {
    return this.deps.instanceId;
  }

  /**
   * How long a finished task's record stays pinned past each status answer.
   *
   * @returns Milliseconds; the task store keeps its poll interval well below it
   */
  get taskPinWindowMs(): number {
    return this.pinWindowMs;
  }

  // ── tasks ────────────────────────────────────────────────────────────────

  /**
   * Start a command as `execCommand` does and, when the caller declared
   * tasks, answer with a task instead of a page if the command is still
   * running when the initial wait ends and nothing else rules a task out.
   *
   * The decision and the binding happen together, with nothing awaited in
   * between: a task is bound when the command still runs (the record is not
   * resting), it has no standard input, the request was not aborted and the
   * task table has room. A replay of an execution already bound answers
   * with the same task while the execution still runs.
   *
   * @param input - The exec_command arguments
   * @param signal - Request abort signal; an aborted request never gets a task
   * @returns The inline result, or the execution now bound to a task
   */
  async execCommandOrTask(input: ExecInput, signal?: AbortSignal): Promise<ExecOutcome> {
    const calledAt = Date.now();
    const { record, effectiveWait, replayed } = await this.admit(input, signal);
    const inline = (): ExecOutcome => ({
      kind: "result",
      result: this.view(record, this.firstPage(record, input, effectiveWait, calledAt), replayed),
    });
    if (record.stdinRequested || this.resting(record) || signal?.aborted === true) return inline();
    const { executionId } = record;
    if (record.task !== null) return record.task.released ? inline() : { kind: "task", executionId };
    this.sweepTaskWindows();
    const outstanding = this.outstandingTasks();
    if (outstanding >= this.taskLimit) {
      this.deps.logger.event("task.declined", { reason: "limit", outstanding });
      return inline();
    }
    const now = Date.now();
    record.task = {
      createdAt: now,
      page: { maxOutputBytes: input.maxOutputBytes, raw: input.raw, verbose: input.verbose },
      cancelRequested: false,
      terminal: null,
      terminalAt: null,
      promisedUntil: now + this.pinWindowMs,
      deliveredAt: null,
      released: false,
    };
    this.deps.logger.event("task.created", {
      executionId,
      outstanding: this.outstandingTasks(),
      pinned: this.pinnedTasks(),
    });
    return { kind: "task", executionId };
  }

  /**
   * Read a task without changing it, as task creation reports it.
   *
   * @param executionId - The task's ID, which is its execution ID
   * @returns The task, or undefined when no retained execution is bound to a task under that ID
   */
  taskView(executionId: string): TaskView | undefined {
    const bound = this.taskRecord(executionId);
    return bound === undefined ? undefined : this.taskViewOf(bound.record, bound.task);
  }

  /**
   * Answer `tasks/get`: freeze the verdict once the record rests, then deliver
   * and release a finished task, or extend a working task's promise.
   *
   * Delivery is decided before the view is built, so the delivering answer
   * already carries the post-delivery `ttlMs`. After a cancel, working
   * answers repeat the last promise instead of extending it.
   *
   * @param executionId - The task's ID, which is its execution ID
   * @returns The task as served, or undefined when it is unknown
   */
  serveTask(executionId: string): TaskView | undefined {
    const bound = this.taskRecord(executionId);
    if (bound === undefined) return undefined;
    const { record, task } = bound;
    const now = Date.now();
    if (task.terminal !== null) {
      if (!task.released) {
        task.deliveredAt = now;
        this.releaseTask(record, "delivered");
      }
    } else if (!task.cancelRequested) task.promisedUntil = now + this.pinWindowMs;
    return this.taskViewOf(record, task);
  }

  /**
   * Answer `tasks/cancel`: request the same stop as `terminate_process`.
   *
   * The stop is requested whatever the verdict, through the same gate
   * `terminate_process` uses, so a cancel and a terminate make identical
   * provider calls. Only a cancel that arrives while the verdict is still
   * open can make the task `cancelled`; the answer is an acknowledgement,
   * and the task stays working until the stop is confirmed.
   *
   * @param executionId - The task's ID, which is its execution ID
   * @returns True when a task is bound under that ID
   */
  cancelTask(executionId: string): boolean {
    const bound = this.taskRecord(executionId);
    if (bound === undefined) return false;
    const { record, task } = bound;
    const verdictOpen = task.terminal === null;
    if (verdictOpen) task.cancelRequested = true;
    this.deps.logger.event("task.cancel_requested", { executionId, verdictOpen });
    this.requestStop(record);
    return true;
  }

  /**
   * Find the retained execution bound to a task, with its verdict brought up to date.
   *
   * @param executionId - The task's ID, which is its execution ID
   * @returns The record and its binding, or undefined when the ID names no retained execution bound to a task
   * @throws {Error} Anything but the `DomainError` a lookup of an unknown or foreign ID raises
   */
  private taskRecord(executionId: string): { record: ExecutionRecord; task: TaskBinding } | undefined {
    this.expireRecords();
    let record: ExecutionRecord;
    try {
      record = this.lookup(executionId);
    } catch (error) {
      if (error instanceof DomainError) return undefined;
      throw error;
    }
    if (record.task === null) return undefined;
    this.settleTask(record);
    return { record, task: record.task };
  }

  /**
   * Freeze a task's verdict at the record's first resting state and log it
   * once. The verdict is `cancelled` only when a cancel arrived while it was
   * open and the command was confirmed stopped on that request; a command
   * that ended any other way, or whose stop is not confirmed, is `completed`.
   * Later changes, such as cleanup confirmed after the verdict, never revise it.
   *
   * @param record - Execution whose binding is settled
   */
  private settleTask(record: ExecutionRecord): void {
    const task = record.task;
    if (task === null || task.terminal !== null || !this.resting(record)) return;
    const cancelled =
      task.cancelRequested &&
      record.status === "exited" &&
      record.stopReason === "user" &&
      this.completionConfirmed(record);
    const now = Date.now();
    task.terminal = cancelled ? "cancelled" : "completed";
    task.terminalAt = now;
    this.deps.logger.event("task.completed", {
      executionId: record.executionId,
      status: task.terminal,
      elapsedMs: now - task.createdAt,
    });
  }

  /**
   * Build a task's view from its binding and the record's compact state.
   *
   * @param record - Execution bound to the task
   * @param task - The record's binding
   * @returns The task as the store reports it
   */
  private taskViewOf(record: ExecutionRecord, task: TaskBinding): TaskView {
    return {
      executionId: record.executionId,
      status: task.terminal ?? "working",
      createdAt: task.createdAt,
      lastUpdatedAt: Math.max(task.createdAt, record.changedAt, task.terminalAt ?? 0, task.deliveredAt ?? 0),
      ttlMs: (task.deliveredAt ?? task.promisedUntil) - task.createdAt,
      page: task.page,
      state: this.compactState(record),
    };
  }

  // ── exec_command ─────────────────────────────────────────────────────────

  async execCommand(input: ExecInput, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const calledAt = Date.now();
    const { record, effectiveWait, replayed } = await this.admit(input, signal);
    return this.view(record, this.firstPage(record, input, effectiveWait, calledAt), replayed);
  }

  /**
   * Validate and start a command, or find the execution an operation ID
   * already started, then make the initial wait.
   *
   * @param input - The exec_command arguments
   * @param signal - Request abort signal; aborting ends only the wait
   * @returns The execution, the wait limit that applied, and whether it was a replay
   */
  private async admit(
    input: ExecInput,
    signal: AbortSignal | undefined,
  ): Promise<{ record: ExecutionRecord; effectiveWait: number; replayed: boolean }> {
    // Earlier runs' environments are retired before this instance starts new ones.
    await this.deps.ready;
    const { config } = this.deps;
    const limits = config.limits;
    if (!this.admitting)
      throw new DomainError("RESOURCE_UNAVAILABLE", "The server is shutting down and admits no new work.", {
        recovery: "Start the command on a new server instance.",
      });
    if (Buffer.byteLength(input.command, "utf8") > limits.commandBytes)
      throw new DomainError("INVALID_ARGUMENT", `command exceeds ${limits.commandBytes} UTF-8 bytes.`);
    if (input.command.includes("\0")) throw new DomainError("INVALID_ARGUMENT", "command must not contain NUL.");
    const envEntries = Object.entries(input.env);
    if (envEntries.length > limits.envEntries)
      throw new DomainError("INVALID_ARGUMENT", `env has more than ${limits.envEntries} entries.`);
    // Callers that skip the tool schema, such as the interactive shell, are held to the same rule.
    if (Object.hasOwn(input.env, "PATH"))
      throw new DomainError("INVALID_ARGUMENT", PATH_OVERRIDE_REFUSAL, { recovery: PATH_OVERRIDE_RECOVERY });
    let envBytes = 0;
    for (const [name, value] of envEntries) {
      if (value.includes("\0")) throw new DomainError("INVALID_ARGUMENT", `env value for ${name} contains NUL.`);
      envBytes += Buffer.byteLength(name, "utf8") + Buffer.byteLength(value, "utf8");
    }
    if (envBytes > limits.envBytes)
      throw new DomainError("INVALID_ARGUMENT", `env exceeds ${limits.envBytes} UTF-8 bytes in total.`);
    const commandEnv = withConfiguredEnv(config.commandEnv, input.env, limits);
    const cwd = resolveCwd(input.cwd ?? config.workdir);
    const checkoutPaths = normalizeCheckoutPaths(input.checkoutPaths);
    const checkoutWaitSeconds = input.checkoutWaitSeconds ?? CHECKOUT_QUEUE_MS / 1000;
    if (
      checkoutPaths.length > 0 &&
      input.checkoutWaitSeconds !== undefined &&
      checkoutWaitSeconds >= input.timeoutSeconds
    )
      throw new DomainError(
        "INVALID_ARGUMENT",
        `checkoutWaitSeconds (${checkoutWaitSeconds}) must be less than timeoutSeconds (${input.timeoutSeconds}); the wait counts against the budget.`,
      );
    const checkoutQueueMs = Math.max(1, checkoutWaitSeconds * 1000);

    const terminal = input.terminal;
    const stdinRequested = input.stdin || terminal;
    // Size never changes the route: serverless runs the requested shape, and a
    // provider rejection of that shape is reported, never downgraded.
    const route = input.timeoutSeconds <= config.limits.serverlessMaxSeconds ? "serverless" : "dedicated";
    const fingerprint = fingerprintOf({
      command: input.command,
      cwd,
      env: Object.fromEntries(envEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      vcpuCount: input.vcpuCount,
      memSizeMib: input.memSizeMib,
      timeoutSeconds: input.timeoutSeconds,
      stdin: stdinRequested,
      terminal,
      checkoutPaths: checkoutPaths.map((path) => path.absolute),
    });

    this.expireRecords();
    if (input.operationId !== undefined) {
      const existingId = this.operations.get(input.operationId);
      const existing = existingId === undefined ? undefined : this.records.get(existingId);
      if (existing !== undefined) {
        if (existing.fingerprint !== fingerprint)
          throw new DomainError(
            "OPERATION_CONFLICT",
            `operationId ${input.operationId} was used with different execution arguments.`,
            { context: { executionId: existing.executionId, accepted: false } },
          );
        const effectiveWait = await this.initialObservation(existing, input.maxOutputBytes, signal, input.waitSeconds);
        return { record: existing, effectiveWait, replayed: true };
      }
    }

    const holding = [...this.records.values()].filter((record) => record.slotHeld);
    if (holding.length >= config.maxConcurrentExecutions) throw this.capacityError(holding);

    if (this.nextCursorHandle > 0xffff_ffff)
      throw new DomainError("RESOURCE_UNAVAILABLE", "This server has reached its execution limit; restart it.");
    const cursorHandle = this.nextCursorHandle++;
    const executionId = `exe-${this.instanceTag}-${randomBytes(8).toString("hex")}`;
    const operationId = input.operationId ?? `op-${randomBytes(8).toString("hex")}`;
    const now = Date.now();
    const bootstrap = buildBootstrap({
      executionId,
      command: input.command,
      cwd,
      envOverrides: commandEnv,
      stdinOpen: stdinRequested,
      terminal,
      toolsDir: config.toolsDir,
      serverInstanceId: this.deps.instanceId,
      ...(config.path === undefined ? {} : { path: config.path }),
      ...(config.commandUser === undefined ? {} : { runAs: config.commandUser }),
      ...(route === "dedicated" && checkoutPaths.length > 0
        ? { checkoutPaths: checkoutPaths.map((path) => path.absolute), checkoutQueueMs }
        : {}),
    });
    // The launcher is a fixed stub of a few hundred bytes, so the only size that varies is the body it
    // evaluates, one launch-environment string with its own bound.
    const bodyBytes = Buffer.byteLength(bootstrap.env[BOOTSTRAP_ENV_NAME] ?? "", "utf8");
    if (bodyBytes > BOOTSTRAP_ENV_BYTES)
      throw new DomainError(
        "INVALID_ARGUMENT",
        `The launch bootstrap is ${bodyBytes} bytes, above its ${BOOTSTRAP_ENV_BYTES}-byte limit. No execution was created.`,
        {
          recovery:
            "Shorten the working directory, the tools directory, the configured path or the checkout paths; the command's own text is not part of the bootstrap.",
        },
      );
    let resolveProcessDone: () => void = () => undefined;
    const processDone = new Promise<void>((resolve) => {
      resolveProcessDone = resolve;
    });
    const record: ExecutionRecord = {
      executionId,
      serverInstanceId: this.deps.instanceId,
      origin: null,
      cursorHandle,
      operationId,
      operationIdSet: input.operationId !== undefined,
      fingerprint,
      route,
      label: input.label ?? null,
      commandSummary: summarize(input.command),
      commandSendsSignals: SENDS_SIGNALS.test(input.command),
      cwd,
      vcpuCount: input.vcpuCount,
      memSizeMib: input.memSizeMib,
      timeoutSeconds: input.timeoutSeconds,
      createdAt: now,
      startedAt: null,
      exitedAt: null,
      completedAt: null,
      deadlineAt: now + input.timeoutSeconds * 1000,
      status: "starting",
      stopReason: null,
      exitCode: null,
      exitReason: null,
      startError: null,
      stdinRequested,
      terminal,
      stdinClosed: !stdinRequested,
      stateVersion: 1,
      transcript: this.deps.spool.create(executionId, config.limits.transcriptBytesPerExecution),
      cleanup:
        route === "dedicated"
          ? { status: "notRequested", detail: "The execution environment is being prepared." }
          : { status: "notRequired", detail: "Serverless execution environments are retired by the provider." },
      durability: { status: "pending", detail: "Shared-disk finalization is not yet observed." },
      slotHeld: true,
      writes: new Map(),
      inputQueue: [],
      pendingInputBytes: 0,
      pumping: false,
      process: null,
      sandbox: null,
      stopRequested: null,
      stopDelivery: null,
      kill: null,
      retirement: null,
      processDone,
      resolveProcessDone,
      head: new Uint8Array(0),
      headState: "pending",
      heldOutput: [],
      sentinel: bootstrap.sentinel,
      cleanupSentinel: bootstrap.cleanupSentinel,
      checkoutPaths: checkoutPaths.map((path) => path.absolute),
      checkoutRelative: checkoutPaths.map((path) => path.relative),
      checkoutRequested: checkoutPaths.map((path) => path.requested),
      delegationIds: [],
      requesterClientId: null,
      hold: null,
      releaseReason: null,
      ledgerFailure: null,
      ledgerRecorded: false,
      providerExitStatus: null,
      checkinFailure: null,
      environmentDeleted: false,
      stopFlushed: null,
      errorTail: new Uint8Array(0),
      watchdog: null,
      waiters: new Set(),
      lastOutputAt: 0,
      lastContactAt: now,
      changedAt: now,
      task: null,
      evidenceProbedAt: 0,
      evidenceProbe: null,
    };
    this.records.set(executionId, record);
    this.orderOf(record);
    this.operations.set(operationId, executionId);
    this.tombstones.delete(operationId);
    this.deps.logger.event("execution.accepted", {
      executionId,
      route,
      timeoutSeconds: input.timeoutSeconds,
      vcpuCount: input.vcpuCount,
      memSizeMib: input.memSizeMib,
      stdin: stdinRequested,
      terminal,
      ...(record.label === null ? {} : { label: record.label }),
      cwd,
      commandBytes: Buffer.byteLength(input.command, "utf8"),
      ...(checkoutPaths.length > 0
        ? { checkoutPaths: JSON.stringify(checkoutPaths.map((path) => path.absolute)), checkoutWaitSeconds }
        : {}),
    });

    const launch: LaunchSpec = {
      script: bootstrap.script,
      env: bootstrap.env,
      vcpuCount: input.vcpuCount,
      memSizeMib: input.memSizeMib,
      timeoutSeconds: input.timeoutSeconds,
      terminal,
      image: config.image,
      ...(route === "serverless" && checkoutPaths.length > 0
        ? { checkoutPaths: checkoutPaths.map((path) => path.relative), checkoutQueueMs }
        : {}),
    };
    const driver = route === "serverless" ? this.runServerless(record, launch) : this.runDedicated(record, launch);
    driver.catch((error: unknown) => this.driverFailed(record, error));
    if (route === "dedicated") {
      record.watchdog = setTimeout(() => this.deadlineReached(record), Math.max(0, record.deadlineAt - Date.now()));
      record.watchdog.unref();
    } else {
      this.armServerlessWatchdog(record, Math.max(0, record.deadlineAt - Date.now()) + this.serverlessOverdueMs);
    }

    const effectiveWait = await this.initialObservation(record, input.maxOutputBytes, signal, input.waitSeconds);
    return { record, effectiveWait, replayed: false };
  }

  /**
   * The page exec_command returns: output from the start, in the requested form.
   *
   * @param record - Execution just started or replayed
   * @param input - The exec_command arguments
   * @param effectiveWait - The wait limit that applied to the call
   * @param calledAt - When the exec_command call began, in epoch milliseconds
   * @returns The page request for the first result
   */
  private firstPage(record: ExecutionRecord, input: ExecInput, effectiveWait: number, calledAt: number): PageRequest {
    return {
      position: record.transcript.earliest,
      tail: false,
      reportSkipped: false,
      maxOutputBytes: input.maxOutputBytes,
      raw: input.raw,
      verbose: input.verbose,
      effectiveWait,
      calledAt,
      runFacts: true,
      tailPreview: true,
      viaCursor: false,
      tailShownFrom: undefined,
    };
  }

  /**
   * Wait before the next sandbox state poll: short at first, so a quick
   * provider is noticed quickly, then doubling up to the poll interval.
   *
   * @param poll - Zero-based count of polls already made in this wait
   * @returns Milliseconds to wait, between `min(INITIAL_POLL_MS, pollIntervalMs)` and `pollIntervalMs`
   */
  private pollDelay(poll: number): number {
    return Math.min(this.pollIntervalMs, INITIAL_POLL_MS * 2 ** Math.min(Math.max(0, poll - FAST_POLLS), 16));
  }

  private initialWindowSeconds(): number {
    return Math.min(this.deps.config.limits.initialObservationSeconds, this.deps.config.maxWaitSeconds);
  }

  /**
   * Wait before exec_command answers: for a command without input, until it
   * settles or the initial window ends; for one with input or a terminal,
   * briefly, for the program's first output, so input can be sent soon.
   *
   * @param record - Execution just started or replayed
   * @param maxOutputBytes - Page size; output filling it ends the brief wait
   * @param signal - Request abort signal; aborting ends only the wait
   * @param requestedSeconds - The caller's `waitSeconds`, capped by the server maximum; undefined uses the initial window
   * @returns The wait limit in seconds that applied
   */
  private async initialObservation(
    record: ExecutionRecord,
    maxOutputBytes: number,
    signal: AbortSignal | undefined,
    requestedSeconds?: number,
  ): Promise<number> {
    if (record.stdinRequested) {
      const seconds = Math.min(INTERACTIVE_WAIT_SECONDS, this.deps.config.maxWaitSeconds);
      await this.collect(record, record.transcript.earliest, seconds * 1000, maxOutputBytes, signal, () =>
        this.ended(record),
      );
      return seconds;
    }
    // The window is not cut at the deadline: a command that overruns a short
    // budget is reported once its stop is confirmed, not at the instant the budget ends.
    const window = requestedSeconds === undefined ? this.initialWindowSeconds() : this.cappedWait(requestedSeconds);
    await this.waitFor(record, window * 1000, signal, () => this.settled(record));
    return window;
  }

  // ── serverless driver ────────────────────────────────────────────────────

  private async runServerless(record: ExecutionRecord, launch: LaunchSpec): Promise<void> {
    const checkout = record.checkoutPaths.length > 0;
    const remaining = this.remainingSeconds(record);
    if (remaining <= 0) {
      this.failStart(record, "DEADLINE_EXCEEDED", "The execution budget expired before the command could start.");
      record.durability = { status: "notApplicable", detail: "The command never ran." };
      this.finalize(record);
      return;
    }
    if (checkout) this.recordServerlessIntent(record);
    let process: RemoteProcess;
    try {
      process = await this.deps.serverless.start({ ...launch, timeoutSeconds: remaining });
    } catch (error) {
      const failure = asProviderError(error);
      if (failure.kind === "transport") {
        this.markUnknown(record, `Starting the execution got no clear answer: ${failure.message}`);
        record.durability = { status: "unverified", detail: "The execution may have run; its writes are unconfirmed." };
        if (checkout) {
          this.markServerlessCheckoutPending(record, "The start outcome is unknown; checkout cleanup is pending.");
          await this.enrolCheckout(record, "outcome_unknown", true);
        }
        this.releaseUnknownAtDeadline(record);
        return;
      }
      // Recorded first, so the conflict description credits the requester's own queued entry to this execution.
      record.requesterClientId = failure.requesterClientId ?? null;
      const code = serverlessStartErrorCode(record, failure);
      if (code === "DELEGATION_CONFLICT")
        this.failStart(record, code, await this.describeCheckoutConflict(record, failure.message));
      else if (failure.kind === "invalid" && checkout) {
        const missing = await this.describeMissingCheckout(record, failure.message);
        this.failStart(record, code, missing.message, missing.path);
      } else this.failStart(record, code, failure.message);
      record.durability = { status: "notApplicable", detail: "The command never ran." };
      if (checkout) await this.enrolCheckout(record, "start_failure");
      this.finalize(record);
      return;
    }
    if (this.abandoned(record)) {
      // The watchdog gave up on this start; a command that begins now must not run unobserved.
      await process.disconnect().catch((error: unknown) =>
        this.deps.logger.event("execution.disconnect_failed", {
          executionId: record.executionId,
          reason: errorMessage(error),
        }),
      );
      if (checkout) await this.enrolCheckout(record, "abandoned");
      return;
    }
    record.process = process;
    this.markRunning(record);
    if (checkout) void this.observeDelegations(record);
    // A stop that arrived while the command was being submitted found no process to kill.
    if (record.stopRequested !== null) void this.stopServerless(record, record.stopRequested);
    void this.pumpInput(record);
    const consumed = await this.consume(record, process);
    let exit: RemoteExit | null = null;
    if (consumed) {
      try {
        exit = await process.wait();
      } catch (error) {
        this.deps.logger.event("execution.wait_failed", {
          executionId: record.executionId,
          reason: errorMessage(error),
        });
      }
    }
    // The watchdog has already reported this execution as overdue and released it.
    if (this.abandoned(record)) return;
    this.closeOutput(record);
    record.resolveProcessDone();
    if (exit === null) {
      // An accepted kill closes the stream without an exit frame: the provider stops the command and its environment.
      if (record.kill !== null && (await record.kill)) {
        this.recordStopped(record);
        if (checkout) await this.enrolCheckout(record, "stopped");
        this.finalize(record);
        return;
      }
      this.markUnknown(record, "The connection to the execution was lost before its exit was observed.");
      record.stopReason = "interrupted";
      record.durability = { status: "unverified", detail: "The execution's writes could not be confirmed." };
      this.failQueuedInput(record, "The connection to the execution was lost.");
      if (checkout) {
        this.markServerlessCheckoutPending(
          record,
          "The connection was lost before the exit was observed; checkout cleanup is pending.",
        );
        await this.enrolCheckout(record, "outcome_unknown", true);
      }
      this.releaseUnknownAtDeadline(record);
      return;
    }
    this.recordExit(record, exit);
    this.failQueuedInput(record, "The execution ended before the input was delivered.");
    if (exit.status === "completed" && record.status === "exited") this.recordCommit(record);
    if (record.durability.status === "failed" && !checkout) await this.noteUnattributedHolds(record);
    if (checkout) {
      const reason: ReleaseReason =
        exit.status !== "completed"
          ? "abnormal_exit"
          : record.durability.status === "failed"
            ? "commit_failed"
            : "exit";
      await this.enrolCheckout(record, reason);
    }
    this.finalize(record);
  }

  /**
   * The refusal of a start at capacity: how many executions hold slots, the
   * first few by ID, label, status and why each still holds its slot, and
   * what "unresolved" means. The context lists a few more with the same
   * facts.
   *
   * @param holding - The executions holding slots, at least the limit
   * @returns The CAPACITY_EXCEEDED error to throw
   */
  private capacityError(holding: readonly ExecutionRecord[]): DomainError {
    const now = Date.now();
    const limit = this.deps.config.maxConcurrentExecutions;
    const slots = holding.map((record) => ({ ...this.holderOf(record, now), slot: slotReason(record) }));
    const holds =
      holding.length === 1
        ? "1 execution holds this server's slot"
        : `${holding.length} executions hold this server's slots`;
    const lead = `${holds} (limit ${limit}); no execution was created.`;
    const meaning = ` An execution holds its slot while it runs and after it ends until its output is closed and its cleanup confirmed ("unresolved"); one whose outcome is unknown holds it until ${UNKNOWN_SLOT_GRACE_MS / 1000} s after its deadline (serverless) or until its environment is deleted (dedicated).`;
    let message = "";
    for (let shown = CAPACITY_HOLDERS_SHOWN; shown >= 0; shown--) {
      const named = slots.slice(0, shown).map((slot) => {
        const label = slot.label === undefined ? "" : ` "${slot.label}"`;
        return `${slot.executionId}${label} (${slot.status} for ${slot.runningSeconds} s, ${SLOT_REASON_TEXT[slot.slot]})`;
      });
      const more = slots.length - named.length;
      const list = named.length === 0 ? "" : ` Holding: ${named.join("; ")}${more > 0 ? ` and ${more} more` : ""}.`;
      message = `${lead}${list}${meaning}`;
      if (Buffer.byteLength(message, "utf8") <= ERROR_DETAIL_BYTES) break;
    }
    return new DomainError("CAPACITY_EXCEEDED", message, {
      context: { holders: slots.slice(0, CAPACITY_HOLDERS_LISTED) },
    });
  }

  /**
   * Who holds checkouts overlapping some workspace paths: this server's
   * executions whose checkout overlaps them (active, or ended with the
   * release not yet confirmed), executions Archil's delegation listing
   * credits by client, and a count of the clients it cannot map. Records
   * read from another instance's registry carry no checkout paths, so their
   * holds are never mapped and count as other clients. Best effort: a
   * listing that fails or is slow leaves only what the records show.
   *
   * @param absolutePaths - Canonical paths under /mnt/archil
   * @returns The holders in agent terms; both fields empty when no holder could be identified
   */
  async describeHolders(absolutePaths: readonly string[]): Promise<HolderReport> {
    return (await this.findHolders(absolutePaths, null)).report;
  }

  private async findHolders(
    paths: readonly string[],
    requester: ExecutionRecord | null,
  ): Promise<{
    report: HolderReport;
    /** The requested paths something was found to overlap. */
    blocked: Set<string>;
    /** Listed overlapping checkouts by canonical path. */
    checkouts: Map<string, { orphaned: boolean; pending: boolean }>;
  }> {
    const now = Date.now();
    const holders = new Map<string, CheckoutHolder>();
    const blocked = new Set<string>();
    const heldPaths: string[] = [];
    for (const other of this.records.values()) {
      if (other === requester || other.origin !== null || !this.holdsCheckout(other)) continue;
      const hit = paths.filter((path) => other.checkoutPaths.some((held) => overlaps(path, held)));
      if (hit.length === 0) continue;
      for (const path of hit) blocked.add(path);
      holders.set(other.executionId, this.holderOf(other, now));
      heldPaths.push(...other.checkoutPaths);
    }
    const checkouts = new Map<string, { orphaned: boolean; pending: boolean }>();
    const others = new Set<string>();
    const backend = this.deps.delegations;
    if (backend !== undefined) {
      let listed: Delegation[] = [];
      try {
        listed = await withTimeout(backend.list(), CONFLICT_LISTING_MS);
      } catch (error) {
        this.deps.logger.event("checkout.conflict_listing_failed", {
          ...(requester === null ? {} : { executionId: requester.executionId }),
          reason: errorMessage(error),
        });
      }
      const owners = this.attributeClients(listed);
      for (const delegation of listed) {
        const path = delegationWorkspacePath(delegation.path);
        if (path === undefined || isDiskRootDelegation(delegation.path)) continue;
        const hit = paths.filter((requested) => overlaps(requested, path));
        if (hit.length === 0) continue;
        const owner = owners.get(delegation.clientId);
        // The requester's own queued request is not a holder.
        if (requester !== null && owner?.executionId === requester.executionId) continue;
        for (const requested of hit) blocked.add(requested);
        const seen = checkouts.get(path);
        checkouts.set(path, {
          orphaned: (seen?.orphaned ?? true) && delegation.isOrphaned,
          pending: (seen?.pending ?? false) || delegation.isPending,
        });
        if (owner !== undefined) {
          if (!holders.has(owner.executionId)) holders.set(owner.executionId, this.creditedHolder(owner, now));
          continue;
        }
        // An unattributed entry within a checkout a named holder has is most likely that holder's.
        if (heldPaths.some((held) => overlaps(held, path))) continue;
        others.add(delegation.clientId);
      }
    }
    return { report: { holders: [...holders.values()], otherClients: others.size }, blocked, checkouts };
  }

  /**
   * Whether an execution of this server may still hold its checkout: it has
   * not ended, or it ran and ended and Archil has not yet confirmed the
   * release. A failed start never held one.
   *
   * @param record - Execution of this instance
   * @returns True when its checkout paths may still be held
   */
  private holdsCheckout(record: ExecutionRecord): boolean {
    if (record.checkoutPaths.length === 0) return false;
    if (!this.ended(record)) return true;
    if (record.status === "failedToStart") return false;
    return record.hold === null || record.hold.state === "held" || record.hold.state === "releasing";
  }

  private holderOf(record: ExecutionRecord, now: number): CheckoutHolder {
    const since = this.ended(record)
      ? (record.exitedAt ?? record.startedAt ?? record.createdAt)
      : (record.startedAt ?? record.createdAt);
    return {
      executionId: record.executionId,
      ...(record.label === null ? {} : { label: record.label }),
      status: record.status,
      runningSeconds: Math.max(0, Math.round((now - since) / 1000)),
      own: record.origin === null,
    };
  }

  /**
   * A holder the delegation listing credits by client: from its record when
   * one is retained, otherwise from its release check, which exists only
   * once it has ended.
   *
   * @param owner - The execution the listing's client is credited to
   * @param owner.executionId - Its execution ID
   * @param owner.label - Its label, or null
   * @param now - Epoch milliseconds the report is made at
   * @returns The holder in agent terms, never marked as started through this server
   */
  private creditedHolder(owner: { executionId: string; label: string | null }, now: number): CheckoutHolder {
    const record = this.records.get(owner.executionId);
    if (record !== undefined) return this.holderOf(record, now);
    const descriptor = this.releases?.descriptors().find((entry) => entry.executionId === owner.executionId);
    const reason = descriptor?.reason;
    return {
      executionId: owner.executionId,
      ...(owner.label === null ? {} : { label: owner.label }),
      status:
        reason === "outcome_unknown" || reason === "abandoned"
          ? "unknown"
          : reason === "start_failure"
            ? "failedToStart"
            : "exited",
      runningSeconds: descriptor === undefined ? 0 : Math.max(0, Math.round((now - descriptor.endedAt) / 1000)),
      own: false,
    };
  }

  /**
   * The start error of a serverless checkout Archil could not set up. The
   * provider does not say which path failed, so each requested path is
   * checked on the disk in parallel, briefly; only a path found definitely
   * missing is named, and a path that could not be checked is never
   * claimed missing. Path lists name the first few and count the rest, so
   * the recovery fits the error bound.
   *
   * @param record - Serverless execution whose mount initialization failed with checkout paths
   * @param detail - The provider's failure text, kept at the end of the message
   * @returns The message, and the first missing path as the caller spelled it when one was found
   */
  private async describeMissingCheckout(
    record: ExecutionRecord,
    detail: string,
  ): Promise<{ message: string; path?: string }> {
    const probe = this.deps.pathExists;
    const found = await Promise.all(
      record.checkoutPaths.map((path) =>
        probe === undefined
          ? Promise.resolve(undefined)
          : withinBudget(
              probe(path).catch(() => undefined),
              MISSING_PATH_PROBE_MS,
            ),
      ),
    );
    const requested = (index: number): string => record.checkoutRequested[index] ?? record.checkoutPaths[index] ?? "";
    const missing = found.flatMap((exists, index) => (exists === false ? [index] : []));
    const unchecked = found.flatMap((exists, index) => (exists === undefined ? [index] : []));
    const provider = ` Archil said: ${detail}`;
    const [first] = missing;
    if (first !== undefined) {
      const rest = missing.length - 1;
      const others = rest === 0 ? "" : ` (${rest} more requested path${rest === 1 ? " is" : "s are"} missing too)`;
      return {
        message: `Archil could not set up the checkout: ${requestedPathsText([requested(first)])} does not exist on the disk${others}. ${MISSING_CHECKOUT_RECOVERY}${provider}`,
        path: requested(first),
      };
    }
    const all = requestedPathsText(record.checkoutPaths.map((_, index) => requested(index)));
    // When no path could be checked, the paths were just named; naming them again would only crowd out the recovery.
    const whether =
      unchecked.length === record.checkoutPaths.length
        ? unchecked.length === 1
          ? "it exists"
          : "they exist"
        : `${requestedPathsText(unchecked.map(requested))} ${unchecked.length === 1 ? "exists" : "exist"}`;
    const check =
      unchecked.length === 0
        ? "and every requested path exists on the disk"
        : `and whether ${whether} could not be checked; check with stat_file, and if one is missing, ${MISSING_CHECKOUT_RECOVERY.charAt(0).toLowerCase()}${MISSING_CHECKOUT_RECOVERY.slice(1)}`;
    return {
      message: `Archil could not set up the checkout of ${all}; it did not name a path, ${check}${unchecked.length === 0 ? "." : ""}${provider}`,
    };
  }

  /**
   * The start error of a checkout that could not be acquired: the requested
   * paths as the caller spelled them (the first few, the rest counted), who holds the overlapping checkouts,
   * what the caller can do, then the overlapping checkout paths. The
   * provider's or guest's own text names raw inode and client IDs, so it goes
   * to the `checkout.conflict` event only.
   *
   * @param record - Execution whose checkout failed with a conflict
   * @param detail - The provider's or guest's failure text, for the operator log
   * @returns The message for `startError`
   */
  private async describeCheckoutConflict(record: ExecutionRecord, detail: string): Promise<string> {
    const { report, blocked, checkouts } = await this.findHolders(record.checkoutPaths, record);
    const listed = [...checkouts.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    this.deps.logger.event("checkout.conflict", {
      executionId: record.executionId,
      requested: JSON.stringify(record.checkoutPaths),
      blockers: JSON.stringify(listed.slice(0, CONFLICT_BLOCKERS_SHOWN)),
      detail: boundErrorDetail(detail),
    });
    const named = record.checkoutPaths
      .map((path, index) => ({ path, requested: record.checkoutRequested[index] ?? path }))
      .filter(({ path }) => blocked.size === 0 || blocked.has(path))
      .map(({ requested }) => requested);
    const subject = `${named.length === 1 ? "Checkout path" : "Checkout paths"} ${requestedPathsText(named)}`;
    const shown = listed.slice(0, CONFLICT_BLOCKERS_SHOWN).map((path) => {
      const state = checkouts.get(path);
      const notes = [...(state?.orphaned ? ["orphaned"] : []), ...(state?.pending ? ["pending"] : [])];
      return notes.length === 0 ? path : `${path} (${notes.join(", ")})`;
    });
    const more = listed.length > shown.length ? ` and ${listed.length - shown.length} more` : "";
    const tail = shown.length === 0 ? "" : ` Overlapping checkouts: ${shown.join("; ")}${more}.`;
    let message = "";
    for (let limit = CONFLICT_BLOCKERS_SHOWN; limit >= 0; limit--) {
      const { text, terminate } = renderHolders(report, limit);
      message = `${subject} ${named.length === 1 ? "overlaps" : "overlap"} a checkout held by ${text}. ${CHECKOUT_CONFLICT_RECOVERY}${terminate}`;
      if (Buffer.byteLength(message, "utf8") <= ERROR_DETAIL_BYTES) break;
    }
    return `${message}${tail}`;
  }

  private recordServerlessIntent(record: ExecutionRecord): void {
    if (record.ledgerRecorded) return;
    this.deps.ownership.recordIntent(record.executionId, new Date(record.deadlineAt).toISOString(), {
      route: "serverless",
      checkoutPaths: record.checkoutPaths,
      releaseCheckUntil: new Date(intentReleaseCheckUntil(record.deadlineAt)).toISOString(),
    });
    record.ledgerRecorded = true;
  }

  private releaseLedger(record: ExecutionRecord): void {
    if (!record.ledgerRecorded) return;
    this.deps.ownership.remove(record.executionId);
    record.ledgerRecorded = false;
  }

  private markServerlessCheckoutPending(record: ExecutionRecord, detail: string): void {
    record.cleanup = { status: "unverified", detail };
    this.touch(record);
  }

  /**
   * Record that the ledger keeps an entry whose cleanup is not confirmed, once per distinct reason.
   *
   * @param record - Execution whose cleanup is unconfirmed
   * @param detail - The cleanup detail now reported
   */
  private recordLedgerFailure(record: ExecutionRecord, detail: string): void {
    if (!record.ledgerRecorded || record.ledgerFailure === detail) return;
    record.ledgerFailure = detail;
    this.deps.ownership.recordCleanupFailure(record.executionId, detail);
  }

  /**
   * Hand an ended checkout execution to the release monitor and wait for its
   * inline check, so the ending's own result usually reports `released`.
   * An execution whose command may still be running is checked only from the
   * retry time, `deadlineAt + 60 s`.
   *
   * @param record - Execution with checkout paths that just ended
   * @param reason - The ending, as the `checkout.release` event names it
   * @param delayed - Whether the command may still be running, so checking waits
   */
  private async enrolCheckout(record: ExecutionRecord, reason: ReleaseReason, delayed = false): Promise<void> {
    if (record.checkoutPaths.length === 0) return;
    record.releaseReason = reason;
    if (record.route === "serverless" && reason !== "exit" && record.durability.status === "confirmed")
      record.durability = {
        status: "unverified",
        detail:
          "The serverless execution's environment ended abnormally; its writes may not have been durably committed.",
      };
    if (this.releases === null) {
      record.hold = {
        state: "releaseUnconfirmed",
        reason: "the host delegation listing is unavailable to this server",
      };
      if (record.route === "serverless" && reason !== "exit") {
        record.cleanup = { status: "unverified", detail: "host delegation cleanup is unavailable" };
        this.recordLedgerFailure(record, record.cleanup.detail);
      }
      this.touch(record);
      return;
    }
    if (record.route === "serverless" && reason !== "exit" && !delayed)
      record.cleanup = {
        status: "inProgress",
        detail: "Checking Archil's delegation listing for the checkout's release.",
      };
    const now = Date.now();
    const checkFrom = delayed ? Math.max(now, record.deadlineAt + OUTCOME_RETRY_MS) : now;
    const owned = new Set(record.delegationIds.map((delegation) => delegation.clientId));
    if (record.requesterClientId !== null) owned.add(record.requesterClientId);
    const descriptor: ReleaseDescriptor = {
      executionId: record.executionId,
      label: record.label,
      route: record.route,
      checkoutPaths: [...record.checkoutPaths],
      recordedIds: record.delegationIds.map((delegation) => ({ ...delegation })),
      ownedClientIds: [...owned],
      requesterClientId: record.requesterClientId,
      reason,
      endedAt: now,
      checkFrom,
      checkUntil: checkFrom + this.releaseWindowMs,
    };
    await this.releases.enrol(descriptor);
  }

  /**
   * Reflect a release monitor change on the execution's record: its hold,
   * and for an abnormal serverless ending its cleanup, which is confirmed
   * only once the hold is released.
   *
   * @param executionId - Execution whose hold changed
   * @param hold - The new hold
   * @param settlement - The final outcome, once checking ended
   * @param seen - What the latest check saw, when it found the checkout still held or could not list
   */
  private holdChanged(
    executionId: string,
    hold: CheckoutHold,
    settlement: ReleaseSettlement | null,
    seen: string | null,
  ): void {
    const record = this.records.get(executionId);
    if (record === undefined) return;
    record.hold = hold;
    const reason = record.releaseReason;
    if (record.route === "serverless" && reason !== null && reason !== "exit") {
      const ending = `The serverless execution ended abnormally (${reason})`;
      if (hold.state === "released") {
        const revoked = settlement?.revoked ?? 0;
        record.cleanup = {
          status: "confirmed",
          detail: `${ending}; Archil's delegation listing confirms its checkout released${
            revoked > 0 ? ` after ${revoked} orphaned delegation(s) were revoked` : ""
          }.`,
        };
        this.deps.logger.event("delegation.cleanup_succeeded", { executionId, reason, revoked });
      } else if (hold.state === "releaseUnconfirmed") {
        record.cleanup = {
          status: "unverified",
          detail: boundErrorDetail(`${ending}; its checkout release is unconfirmed: ${hold.reason}.`),
        };
        this.recordLedgerFailure(record, record.cleanup.detail);
        this.deps.logger.event("delegation.cleanup_failed", { executionId, reason: hold.reason });
      } else if (hold.state === "releasing" && seen !== null) {
        record.cleanup = {
          status: "unverified",
          detail: boundErrorDetail(
            `${ending}; its checkout is not confirmed released yet: ${seen}. Checking continues until ${hold.checkingUntil}.`,
          ),
        };
        this.recordLedgerFailure(record, record.cleanup.detail);
      }
    }
    if (settlement !== null && record.slotHeld && this.completionConfirmed(record)) {
      record.slotHeld = false;
      record.completedAt = Date.now();
    }
    this.touch(record);
  }

  /**
   * Record the delegations a serverless checkout holds, from one bounded
   * listing taken once its start succeeded. A granted checkout is exclusive,
   * so an active entry at a requested path is this execution's. Nothing is
   * recorded once the execution has ended, since another client may then
   * hold the path; pending entries are never recorded.
   *
   * @param record - Serverless execution whose start just succeeded
   */
  private async observeDelegations(record: ExecutionRecord): Promise<void> {
    const backend = this.deps.delegations;
    if (backend === undefined) return;
    let listed: Delegation[];
    try {
      listed = await withTimeout(backend.list(), CONFLICT_LISTING_MS);
    } catch (error) {
      this.deps.logger.event("checkout.observe_failed", {
        executionId: record.executionId,
        reason: errorMessage(error),
      });
      return;
    }
    if (record.status !== "running" || record.releaseReason !== null) return;
    const requested = new Set(record.checkoutPaths);
    const observed = listed
      .filter((delegation) => !delegation.isPending && !delegation.isOrphaned)
      .filter((delegation) => {
        const path = delegationWorkspacePath(delegation.path);
        return path !== undefined && requested.has(path);
      })
      .map((delegation) => ({ clientId: delegation.clientId, inodeId: delegation.inodeId }));
    if (observed.length === 0) return;
    record.delegationIds = observed;
    if (record.ledgerRecorded) this.deps.ownership.recordDelegations?.(record.executionId, observed);
  }

  /**
   * After a commit failure of an execution without checkout paths, name the
   * write delegations Archil lists that no running execution of this server
   * accounts for; such an implicit hold is likely what blocks the paths now.
   * Nothing is revoked, and a failed listing adds nothing.
   *
   * @param record - Serverless execution whose durability just became failed
   */
  private async noteUnattributedHolds(record: ExecutionRecord): Promise<void> {
    const backend = this.deps.delegations;
    if (backend === undefined) return;
    let listed: Delegation[];
    try {
      listed = await withTimeout(backend.list(), CONFLICT_LISTING_MS);
    } catch (error) {
      this.deps.logger.event("checkout.commit_listing_failed", {
        executionId: record.executionId,
        reason: errorMessage(error),
      });
      return;
    }
    const attributed = this.attributeClients(listed);
    const paths = new Set<string>();
    let root = false;
    for (const delegation of listed) {
      if (delegation.isPending || attributed.has(delegation.clientId)) continue;
      const path = delegationWorkspacePath(delegation.path);
      if (path === undefined) continue;
      // A writing mount's implicit root delegation does not block writes beneath it; it is named only when alone.
      if (isDiskRootDelegation(delegation.path)) root = true;
      else paths.add(path);
    }
    let sentence: string;
    if (paths.size > 0) {
      const named = [...paths].sort().slice(0, CONFLICT_BLOCKERS_SHOWN).join(", ");
      sentence = `Archil lists write delegations on ${named} held by another client; list_processes includeCheckouts shows them.`;
    } else if (root) {
      const holder = this.serverlessRunning(record) ? ", held by this server's running executions" : "";
      sentence = `Archil lists only the implicit delegation a writing mount takes on the disk root${holder}; it does not block writes beneath it.`;
    } else return;
    record.durability = { ...record.durability, detail: `${record.durability.detail} ${sentence}` };
    this.touch(record);
  }

  // ── dedicated driver ─────────────────────────────────────────────────────

  private async runDedicated(record: ExecutionRecord, launch: LaunchSpec): Promise<void> {
    const { ownership, dedicated } = this.deps;
    const remaining = this.remainingSeconds(record);
    ownership.recordIntent(record.executionId, new Date(record.deadlineAt).toISOString(), {
      route: "dedicated",
      checkoutPaths: record.checkoutPaths,
    });
    record.ledgerRecorded = true;
    const labels = { [OWNER_LABEL]: ownership.ownerId, [EXECUTION_LABEL]: record.executionId };
    let sandbox: DedicatedSandbox | null = null;
    try {
      sandbox = await dedicated.create({
        labels,
        vcpuCount: record.vcpuCount,
        memSizeMib: record.memSizeMib,
        image: launch.image,
        maxTtlSeconds: sandboxTtl(remaining),
      });
    } catch (error) {
      const failure = asProviderError(error);
      if (failure.kind !== "transport") {
        ownership.remove(record.executionId);
        record.ledgerRecorded = false;
        this.failStart(record, startErrorCode(failure), failure.message);
        record.cleanup = { status: "notRequired", detail: "No execution environment was created." };
        record.durability = { status: "notApplicable", detail: "The command never ran." };
        this.finalize(record);
        return;
      }
      sandbox = await this.findByLabels(labels);
      if (sandbox === null) {
        this.failStart(record, "OUTCOME_UNKNOWN", `Sandbox creation had an unknown outcome: ${failure.message}`);
        record.cleanup = {
          status: "unverified",
          detail: "A sandbox may have been created; ownership reconciliation continues.",
        };
        record.durability = { status: "notApplicable", detail: "The command never ran." };
        this.touch(record);
        return;
      }
    }
    record.sandbox = sandbox;
    ownership.recordSandbox(record.executionId, sandbox.id);
    this.touch(record);

    // Wait for the sandbox to run, without launching after the deadline or a stop request.
    for (let poll = 0; ; poll++) {
      if (record.stopRequested !== null) {
        this.failStart(
          record,
          unstartedCode(record.stopRequested),
          "The execution was stopped before its command started.",
        );
        record.stopReason = record.stopRequested;
        // The stop reached the environment: its command never launches, and it is retired now.
        record.stopDelivery = "delivered";
        record.durability = { status: "notApplicable", detail: "The command never ran." };
        await this.retire(record);
        return;
      }
      if (Date.now() >= record.deadlineAt) {
        this.failStart(
          record,
          "DEADLINE_EXCEEDED",
          "The execution budget expired while its environment was provisioning.",
        );
        record.stopReason = "timeout";
        record.durability = { status: "notApplicable", detail: "The command never ran." };
        await this.retire(record);
        return;
      }
      let state: Awaited<ReturnType<DedicatedSandbox["refresh"]>>;
      try {
        state = await sandbox.refresh();
      } catch (error) {
        this.deps.logger.event("sandbox.refresh_failed", {
          executionId: record.executionId,
          reason: errorMessage(error),
        });
        await sleep(this.pollDelay(poll));
        continue;
      }
      if (state.status === "running") {
        const mismatch = this.configurationMismatch(record, state);
        if (mismatch !== null) {
          this.failStart(
            record,
            "PROVIDER_REJECTED",
            `The execution environment does not match the requested configuration: ${mismatch}. The command was not started.`,
          );
          record.durability = { status: "notApplicable", detail: "The command never ran." };
          if (!ownedBy(state.labels, labels)) {
            // Without the exact ownership labels this server cannot treat the environment as its own.
            const reason = "the environment lacks this server's ownership labels, so it was not deleted";
            ownership.recordCleanupFailure(record.executionId, reason);
            record.cleanup = { status: "unverified", detail: `Cleanup was not attempted: ${reason}.` };
            this.touch(record);
            return;
          }
          await this.retire(record);
          return;
        }
        break;
      }
      if (state.status !== "pending") {
        this.failStart(
          record,
          "RESOURCE_UNAVAILABLE",
          `The execution environment entered ${state.status}${state.exitReason ? ` (${state.exitReason})` : ""} before the command started.`,
        );
        record.durability = { status: "notApplicable", detail: "The command never ran." };
        await this.retire(record);
        return;
      }
      await sleep(this.pollDelay(poll));
    }

    const left = this.remainingSeconds(record);
    if (left <= 0 || record.stopRequested !== null) {
      this.failStart(record, unstartedCode(record.stopRequested ?? "timeout"), "The command was not started.");
      record.stopReason = record.stopRequested ?? "timeout";
      if (record.stopRequested !== null) record.stopDelivery = "delivered";
      record.durability = { status: "notApplicable", detail: "The command never ran." };
      await this.retire(record);
      return;
    }
    let process: RemoteProcess;
    try {
      process = await sandbox.run({
        script: launch.script,
        env: launch.env,
        timeoutSeconds: left,
        terminal: launch.terminal,
      });
    } catch (error) {
      const failure = asProviderError(error);
      if (failure.kind === "transport") {
        this.markUnknown(record, `Starting the command got no clear answer: ${failure.message}`);
        record.stopReason = "interrupted";
      } else {
        this.failStart(record, startErrorCode(failure), failure.message);
        record.durability = { status: "notApplicable", detail: "The command never ran." };
      }
      record.resolveProcessDone();
      await this.retire(record);
      return;
    }
    record.process = process;
    this.markRunning(record);
    // A stop that arrived while the command was being submitted found no process to kill.
    if (record.stopRequested !== null) void this.stopDedicated(record, record.stopRequested);
    void this.pumpInput(record);

    let exit: RemoteExit | null = null;
    let current = process;
    for (let attempt = 0; ; attempt++) {
      const consumed = await this.consume(record, current);
      if (consumed) {
        try {
          exit = await current.wait();
          break;
        } catch (error) {
          this.deps.logger.event("execution.wait_failed", {
            executionId: record.executionId,
            reason: errorMessage(error),
          });
        }
      }
      if (record.stopRequested !== null || attempt >= REATTACH_ATTEMPTS || Date.now() >= record.deadlineAt) break;
      // A dropped process stream may reattach to the same process from the last contiguous byte.
      try {
        const state = await sandbox.refresh();
        if (state.status !== "running") break;
        await sleep(500 * 2 ** attempt);
        current = await sandbox.attach(process.id, this.providerOffset(record));
        record.process = current;
        record.lastContactAt = Date.now();
        this.deps.logger.event("execution.reattached", { executionId: record.executionId, attempt: attempt + 1 });
      } catch (error) {
        this.deps.logger.event("execution.reattach_failed", {
          executionId: record.executionId,
          reason: errorMessage(error),
        });
      }
    }
    // A checkout the guest could not acquire is described before the failure is
    // recorded, so the first result that reports it already names the holders.
    const failure = exit === null ? null : this.bootstrapFailure(record);
    // The guest passes on the Archil CLI's text, cut to 400 characters. The requester is recorded, as on the
    // serverless route, only when that text names it with the same queue-timeout wording; the CLI's wording is not
    // measured live, so a guest text without it leaves the requester unknown and its queued entry may count as
    // another client.
    if (failure?.code === "DELEGATION_CONFLICT")
      record.requesterClientId = conflictRequesterClientId(failure.message) ?? null;
    const conflict =
      failure?.code === "DELEGATION_CONFLICT"
        ? await this.describeCheckoutConflict(record, failure.message)
        : undefined;
    this.closeOutput(record);
    record.resolveProcessDone();
    if (exit !== null) this.recordExit(record, exit, conflict);
    else if (record.status !== "exited") {
      this.markUnknown(record, "The connection to the command was lost before its exit was observed.");
      record.stopReason ??= record.stopRequested ?? "interrupted";
    }
    this.failQueuedInput(record, "The execution ended before the input was delivered.");
    await this.retire(record);
  }

  /**
   * Clean stop, flush evidence, deletion and confirmation; idempotent.
   *
   * @param record - Dedicated or serverless execution to finalize
   * @returns The shared retirement promise; concurrent callers await the same run
   */
  private retire(record: ExecutionRecord): Promise<void> {
    record.retirement ??= this.performRetirement(record).finally(() => {
      record.retirement = null;
    });
    return record.retirement;
  }

  private async performRetirement(record: ExecutionRecord): Promise<void> {
    const sandbox = record.sandbox;
    if (sandbox === null) {
      this.finalize(record);
      return;
    }
    this.deps.ownership.recordRetiring(record.executionId);
    record.cleanup = { status: "inProgress", detail: "Stopping the execution environment." };
    this.touch(record);
    if (!record.environmentDeleted) {
      let stopped = false;
      let flushed = false;
      try {
        const state = await sandbox.stop();
        stopped = ["stopped", "exited", "failed", "deleted", "absent"].includes(state.status);
        flushed = state.status === "stopped";
        if (!stopped) throw new Error(`the environment is ${state.status} after the stop request`);
      } catch (error) {
        const reason = errorMessage(error);
        this.deps.ownership.recordCleanupFailure(record.executionId, reason);
        record.cleanup = { status: "unverified", detail: `Stopping the environment was not confirmed: ${reason}` };
        if (record.durability.status === "pending")
          record.durability = {
            status: "unverified",
            detail: "The clean stop that flushes the workspace was not observed.",
          };
        this.touch(record);
        this.deps.logger.event("sandbox.stop_failed", { executionId: record.executionId, reason });
        return;
      }
      record.stopFlushed = flushed;
      if (record.status === "running") {
        // The environment is stopped, so the command is gone; its exit status was not observed.
        record.status = "exited";
        record.exitedAt ??= Date.now();
        record.stopReason ??= record.stopRequested ?? "interrupted";
        record.exitCode = null;
      } else if (record.status === "unknown") {
        // The connection was lost before the exit: only the exit-status file, final now that the environment
        // is stopped, can say how the command ended. Without it the outcome stays unknown.
        await this.settleFromEvidence(record);
      }
      record.stdinClosed = true;
      this.closeOutput(record);
      record.resolveProcessDone();
      this.applyStopDurability(record, flushed);
      try {
        await sandbox.delete();
        await this.awaitDeletion(sandbox);
        record.environmentDeleted = true;
      } catch (error) {
        const reason = errorMessage(error);
        this.deps.ownership.recordCleanupFailure(record.executionId, reason);
        record.cleanup = {
          status: "unverified",
          detail: `The environment is stopped; deletion was not confirmed: ${reason}`,
        };
        this.deps.logger.event("sandbox.delete_failed", { executionId: record.executionId, reason });
        // The environment may still hold its checkout, so checking waits as for an unknown outcome.
        await this.enrolCheckout(record, this.dedicatedReleaseReason(record), true);
        this.finalize(record);
        return;
      }
    }

    if (record.checkoutPaths.length > 0 && this.dedicatedDelegationCleanupNeeded(record)) {
      const result = await this.releaseDedicatedDelegations(record);
      if (!result.ok) {
        const checkin =
          record.checkinFailure === null
            ? "its checkout delegations could not be released"
            : `guest check-in failed (${record.checkinFailure}) and host revocation could not release its checkout delegations`;
        const reason = boundErrorDetail(`The environment is stopped and deleted, but ${checkin}: ${result.detail}`);
        this.deps.ownership.recordCleanupFailure(record.executionId, reason);
        record.cleanup = { status: "unverified", detail: reason };
        this.touch(record);
        this.deps.logger.event("delegation.cleanup_failed", {
          executionId: record.executionId,
          route: "dedicated",
          reason,
        });
        await this.enrolCheckout(record, this.dedicatedReleaseReason(record));
        this.finalize(record);
        return;
      }
      if (result.revoked > 0)
        this.deps.logger.event("delegation.cleanup_succeeded", {
          executionId: record.executionId,
          route: "dedicated",
          revoked: result.revoked,
        });
    }
    record.cleanup = { status: "confirmed", detail: "The execution environment is stopped and deleted." };
    this.releaseLedger(record);
    await this.enrolCheckout(record, this.dedicatedReleaseReason(record));
    this.finalize(record);
  }

  /**
   * The ending a dedicated execution's release check reports.
   *
   * @param record - Dedicated execution whose environment was retired
   * @returns The release reason matching how it ended
   */
  private dedicatedReleaseReason(record: ExecutionRecord): ReleaseReason {
    if (record.status === "failedToStart") return "start_failure";
    if (record.status === "unknown") return "outcome_unknown";
    if (record.stopRequested !== null) return "stopped";
    if (record.status === "exited" && record.providerExitStatus === "completed") return "exit";
    return "abnormal_exit";
  }

  /**
   * The durability a dedicated execution has once its environment has
   * stopped: confirmed when the stop flushed the workspace and the command
   * completed on its own, otherwise unverified with the reason. A durability
   * already settled any other way is left alone.
   *
   * @param record - Dedicated execution whose environment has stopped
   * @param flushed - Whether the stop flushed the workspace
   */
  private applyStopDurability(record: ExecutionRecord, flushed: boolean): void {
    if (record.durability.status !== "pending" && record.durability.status !== "unverified") return;
    const completedNormally = record.stopRequested === null && record.status === "exited" && record.stopReason === null;
    record.durability =
      flushed && completedNormally
        ? { status: "confirmed", detail: "A clean stop flushed the shared workspace before deletion." }
        : flushed
          ? {
              status: "unverified",
              detail:
                "The environment stopped cleanly, but the command was interrupted; not all of its writes may be committed.",
            }
          : { status: "unverified", detail: "The environment ended without an observed clean stop." };
  }

  private dedicatedDelegationCleanupNeeded(record: ExecutionRecord): boolean {
    if (record.checkoutPaths.length === 0) return false;
    if (record.status === "failedToStart" && record.checkinFailure === null) return false;
    return !(
      record.status === "exited" &&
      record.providerExitStatus === "completed" &&
      record.stopRequested === null &&
      record.checkinFailure === null
    );
  }

  private releaseDedicatedDelegations(record: ExecutionRecord): Promise<DelegationReleaseResult> {
    const backend = this.deps.delegations;
    if (backend === undefined)
      return Promise.resolve({ ok: false, detail: "host delegation cleanup is unavailable", revoked: 0 });
    return releaseOrphanedDelegations(backend, {
      route: "dedicated",
      checkoutPaths: record.checkoutPaths,
      recordedIds: record.delegationIds,
    });
  }

  /**
   * Wait until the provider reports the sandbox gone. An accepted deletion
   * request, or a sandbox still deleting, does not confirm cleanup.
   *
   * @param sandbox - Dedicated sandbox whose deletion was requested
   * @throws {Error} When the sandbox is in a state other than absent, deleted or deleting, or is still deleting after the confirmation window
   */
  private async awaitDeletion(sandbox: DedicatedSandbox): Promise<void> {
    const deadline = Date.now() + DELETION_CONFIRMATION_MS;
    for (let poll = 0; ; poll++) {
      const state = await sandbox.refresh();
      if (state.status === "absent" || state.status === "deleted") return;
      if (state.status !== "deleting") throw new Error(`the environment is still ${state.status} after deletion`);
      if (Date.now() >= deadline) throw new Error("the environment was still deleting when confirmation stopped");
      await sleep(this.pollDelay(poll));
    }
  }

  /**
   * Describe how a running sandbox differs from what was requested, or null when it matches.
   *
   * @param record - Execution holding the requested vCPU count and memory
   * @param state - Provider snapshot of the sandbox: labels, settings and mounts
   * @returns Reason fragment for the first mismatch found (labels, size, timeout action, idle TTL or workspace mount), or null when the sandbox is as requested
   */
  private configurationMismatch(record: ExecutionRecord, state: SandboxSnapshot): string | null {
    const expectedLabels = { [OWNER_LABEL]: this.deps.ownership.ownerId, [EXECUTION_LABEL]: record.executionId };
    if (!ownedBy(state.labels, expectedLabels)) return "its ownership labels differ";
    const settings = state.settings;
    if (settings === null) return "its configuration was not reported";
    if (settings.vcpuCount !== record.vcpuCount)
      return `it has ${settings.vcpuCount} vCPUs instead of ${record.vcpuCount}`;
    if (settings.memSizeMib !== record.memSizeMib)
      return `it has ${settings.memSizeMib} MiB instead of ${record.memSizeMib}`;
    if (settings.onTimeout !== "delete") return `its timeout action is ${settings.onTimeout} instead of delete`;
    if (settings.idleTtlSeconds !== 0) return `its idle TTL is ${settings.idleTtlSeconds} seconds instead of 0`;
    const workspace = settings.mounts.filter((mount) => mount.path === WORKSPACE_ROOT);
    const mount = workspace[0];
    if (workspace.length !== 1 || mount === undefined) return `it does not mount one disk at ${WORKSPACE_ROOT}`;
    if (mount.diskId !== this.deps.config.diskId)
      return `it mounts ${mount.diskId} instead of ${this.deps.config.diskId}`;
    if (!mount.conditional || mount.readOnly) return "its workspace mount is not a conditional read-write mount";
    return null;
  }

  // ── shared driver helpers ────────────────────────────────────────────────

  /**
   * Drain output into the transcript. Returns false when the stream failed.
   *
   * @param record - Execution whose transcript receives the output
   * @param process - Remote process whose output stream is read to its end
   * @returns True when the stream ended normally; false when it failed part-way
   */
  private async consume(record: ExecutionRecord, process: RemoteProcess): Promise<boolean> {
    let first = true;
    try {
      for await (const chunk of process.output()) {
        if (first) {
          first = false;
          this.deps.logger.event("execution.first_output", {
            executionId: record.executionId,
            elapsedMs: Date.now() - record.createdAt,
          });
        }
        const expected = this.providerOffset(record);
        if (chunk.offset + chunk.data.byteLength <= expected) continue;
        const data = chunk.offset < expected ? chunk.data.subarray(expected - chunk.offset) : chunk.data;
        const stream: OutputStream = record.terminal ? "terminal" : chunk.stream;
        this.captureHead(record, data);
        if (record.terminal || chunk.stream === "stderr") record.errorTail = keepTail(record.errorTail, data);
        record.lastOutputAt = Date.now();
        record.lastContactAt = record.lastOutputAt;
        this.persist(record);
        this.appendOutput(record, stream, data);
        this.providerOffsets.set(record.executionId, Math.max(expected, chunk.offset + chunk.data.byteLength));
        this.notify(record);
      }
      return true;
    } catch (error) {
      this.deps.logger.event("execution.stream_failed", {
        executionId: record.executionId,
        reason: errorMessage(error),
      });
      return false;
    }
  }

  private readonly providerOffsets = new Map<string, number>();

  private providerOffset(record: ExecutionRecord): number {
    return this.providerOffsets.get(record.executionId) ?? 0;
  }

  /**
   * Hold back output only until it cannot be the bootstrap sentinel, so a
   * bootstrap failure reaches `startError` without entering the transcript.
   *
   * @param record - Execution receiving the chunk; its head state decides whether the chunk is held or appended
   * @param stream - Stream the chunk arrived on
   * @param data - Chunk bytes not yet seen at the provider offset
   */
  private appendOutput(record: ExecutionRecord, stream: OutputStream, data: Uint8Array): void {
    if (record.headState === "output") {
      record.transcript.append(stream, data);
      return;
    }
    if (record.headState === "bootstrap") return;
    record.heldOutput.push({ stream, data });
    const held = Buffer.concat(record.heldOutput.map((entry) => entry.data));
    const sentinel = Buffer.from(record.sentinel, "utf8");
    const compared = Math.min(held.byteLength, sentinel.byteLength);
    if (!held.subarray(0, compared).equals(sentinel.subarray(0, compared))) this.releaseHeldOutput(record);
    else if (held.byteLength >= sentinel.byteLength) {
      record.headState = "bootstrap";
      record.heldOutput = [];
    }
  }

  /**
   * No more output can arrive: release anything held back, then close the transcript.
   *
   * @param record - Execution whose output has ended
   */
  private closeOutput(record: ExecutionRecord): void {
    this.releaseHeldOutput(record);
    record.transcript.close();
  }

  private releaseHeldOutput(record: ExecutionRecord): void {
    if (record.headState !== "pending") return;
    record.headState = "output";
    for (const entry of record.heldOutput) record.transcript.append(entry.stream, entry.data);
    record.heldOutput = [];
  }

  private captureHead(record: ExecutionRecord, data: Uint8Array): void {
    if (record.head.byteLength >= HEAD_BYTES) return;
    const take = data.subarray(0, HEAD_BYTES - record.head.byteLength);
    const head = new Uint8Array(record.head.byteLength + take.byteLength);
    head.set(record.head);
    head.set(take, record.head.byteLength);
    record.head = head;
  }

  /**
   * The bootstrap failure the guest reported at the head of its output, if any.
   *
   * @param record - Execution whose head output has been captured
   * @returns The tagged code and its text, BOOTSTRAP_FAILED for an untagged line, or null when the command started
   */
  private bootstrapFailure(record: ExecutionRecord): { code: string; message: string } | null {
    const head = Buffer.from(record.head).toString("utf8");
    if (!head.startsWith(record.sentinel)) return null;
    const line = head.slice(record.sentinel.length).split("\n", 1)[0]?.trim() ?? "";
    const tagged = /^\[([A-Z_]+)\](?:\s+(.*))?$/u.exec(line);
    const candidate = tagged?.[1];
    const knownCode =
      candidate === "NOT_FOUND" ||
      candidate === "DELEGATION_CONFLICT" ||
      candidate === "INVALID_ARGUMENT" ||
      candidate === "BOOTSTRAP_FAILED";
    const code = knownCode ? candidate : "BOOTSTRAP_FAILED";
    const message = knownCode ? (tagged?.[2] ?? "").trim() : line;
    return { code, message: message || "The guest bootstrap failed." };
  }

  /**
   * The requested checkout path a guest `NOT_FOUND` names, which the bootstrap words as `checkout <path> failed`.
   *
   * @param record - Dedicated execution whose bootstrap failed
   * @param message - The guest's failure text
   * @returns The path as the caller spelled it, or undefined when the text names no requested path
   */
  private missingCheckoutIn(record: ExecutionRecord, message: string): string | undefined {
    let best: number | undefined;
    record.checkoutPaths.forEach((path, index) => {
      if (!message.startsWith(`checkout ${path} `)) return;
      if (best === undefined || path.length > (record.checkoutPaths[best] ?? "").length) best = index;
    });
    return best === undefined ? undefined : (record.checkoutRequested[best] ?? record.checkoutPaths[best]);
  }

  /**
   * Record the observed exit: a bootstrap failure as failedToStart, otherwise the command's exit.
   *
   * @param record - Execution whose exit frame arrived
   * @param exit - The exit the provider reported
   * @param conflictMessage - The rebuilt message for a checkout conflict the guest reported, replacing its text
   */
  private recordExit(record: ExecutionRecord, exit: RemoteExit, conflictMessage?: string): void {
    if (record.headState !== "bootstrap") this.releaseHeldOutput(record);
    record.exitedAt = Date.now();
    record.lastContactAt = record.exitedAt;
    record.providerExitStatus = exit.status;
    // The exit frame arrived, so the file the bootstrap may have left is not needed.
    this.removeExitStatus(record);
    this.consumeCheckinMarker(record);
    record.stdinClosed = true;
    const failure = this.bootstrapFailure(record);
    if (failure !== null) {
      const code = failure.code;
      const missing = code === "NOT_FOUND" ? this.missingCheckoutIn(record, failure.message) : undefined;
      const message =
        code === "DELEGATION_CONFLICT" && conflictMessage !== undefined
          ? conflictMessage
          : missing === undefined
            ? failure.message
            : `${failure.message.replace(/[.\s]*$/u, ".")} ${MISSING_CHECKOUT_RECOVERY}`;
      record.status = "failedToStart";
      record.startError = {
        code,
        message: boundErrorDetail(message),
        ...(missing === undefined ? {} : { missingCheckoutPath: missing }),
      };
      record.exitCode = null;
      record.durability = { status: "notApplicable", detail: "The command never ran." };
      this.deps.logger.event("execution.exited", {
        executionId: record.executionId,
        status: exit.status,
        elapsedMs: record.exitedAt - record.createdAt,
        exitCode: null,
        startError: code,
      });
      this.touch(record);
      return;
    }
    record.status = "exited";
    record.exitCode = exit.exitCode;
    // Archil reports a command that a signal ended as exit code -1 and names neither the signal nor a reason.
    // A completed 128+N is Bash's own report of signal N; a stop on timeout or request keeps its stop phrase.
    record.exitReason =
      exit.reason ??
      (exit.exitCode === SIGNALLED_EXIT_CODE
        ? signalledExitReason(record.commandSendsSignals)
        : exit.status === "completed" && exit.exitCode !== null
          ? signalExitReason(exit.exitCode, record.commandSendsSignals)
          : null);
    // Operators count signal deaths by type from this event, so it carries the code, the signal and the reason.
    this.deps.logger.event("execution.exited", {
      executionId: record.executionId,
      status: exit.status,
      elapsedMs: record.exitedAt - record.createdAt,
      exitCode: record.exitCode,
      signal: exit.status === "completed" ? signalNameOf(record.exitCode) : null,
      exitReason: record.exitReason,
    });
    if (exit.status === "timed_out") record.stopReason = "timeout";
    else if (exit.status === "cancelled") record.stopReason = record.stopRequested ?? "interrupted";
    if (exit.status !== "completed" && record.durability.status === "pending")
      record.durability = {
        status: "unverified",
        detail: "The command was stopped before completing; writes it had not flushed with fsync may be lost.",
      };
    this.touch(record);
  }

  /**
   * Parse the bootstrap's internal check-in failure marker from the end of
   * stderr and remove it from the visible transcript so the command's own
   * output and exit status remain intact.
   *
   * @param record - Dedicated execution whose command output has ended
   */
  private consumeCheckinMarker(record: ExecutionRecord): void {
    if (record.route !== "dedicated" || record.checkoutPaths.length === 0 || record.checkinFailure !== null) return;
    const tail = Buffer.from(record.errorTail);
    const prefix = Buffer.from(record.cleanupSentinel, "utf8");
    const at = tail.lastIndexOf(prefix);
    if (at === -1) return;
    const after = at + prefix.length;
    if (tail[after] !== 0x20) return;
    const lineEnd = tail.indexOf(0x0a, after);
    const lineStopRaw = lineEnd === -1 ? tail.length : lineEnd;
    const lineStop = lineStopRaw > after && tail[lineStopRaw - 1] === 0x0d ? lineStopRaw - 1 : lineStopRaw;
    const message =
      tail
        .subarray(after + 1, lineStop)
        .toString("utf8")
        .trim() || "archil checkin failed";
    const withNewline = tail.subarray(at, lineEnd === -1 ? tail.length : lineEnd + 1);
    if (!record.transcript.stripTrailingBytes(withNewline)) {
      if (!record.transcript.removeLastOccurrence(withNewline)) {
        if (!record.transcript.stripTrailingBytes(tail.subarray(at, lineStop)))
          record.transcript.removeLastOccurrence(tail.subarray(at, lineStop));
      }
    }
    record.checkinFailure = boundErrorDetail(message);
    this.deps.logger.event("execution.checkin_failed", {
      executionId: record.executionId,
      reason: record.checkinFailure,
    });
    this.touch(record);
  }

  /**
   * Durability of a serverless command the provider reports completed. The
   * server makes no request of its own here: Archil commits a finished
   * serverless command's writes before it returns the exit, and reports a
   * failed commit as {@link COMMIT_FAILURE_NOTICE} at the end of stderr.
   *
   * @param record - Serverless execution whose exit was just recorded
   */
  private recordCommit(record: ExecutionRecord): void {
    if (record.durability.status !== "pending") return;
    const text = Buffer.from(record.errorTail).toString("utf8");
    const visible = record.terminal ? cleanTerminalText(text, true).text : text;
    const lastLine = (
      visible
        .trimEnd()
        .split(/\r\n|\r|\n/u)
        .at(-1) ?? ""
    ).trim();
    if (lastLine.startsWith(COMMIT_FAILURE_NOTICE))
      record.durability = {
        status: "failed",
        detail: `Archil reported that committing the command's writes to the disk failed ("${COMMIT_FAILURE_NOTICE}"); some of its writes may be missing.`,
      };
    else if (record.exitCode !== 0 && lastLine.includes(OUTPUT_TRUNCATED_NOTICE))
      record.durability = {
        status: "unverified",
        detail:
          "The command failed and Archil cut its error output at the 4 MiB limit, so a report that committing its writes failed may have been dropped.",
      };
    else
      record.durability = {
        status: "confirmed",
        detail:
          "Archil commits a finished serverless command's writes before returning its exit and reported no commit failure. This rests on Archil's documented guarantee for serverless execution; this server did not check the disk itself.",
      };
    this.touch(record);
  }

  private markRunning(record: ExecutionRecord): void {
    record.status = "running";
    record.startedAt = Date.now();
    record.lastContactAt = record.startedAt;
    this.deps.logger.event("execution.running", {
      executionId: record.executionId,
      route: record.route,
      elapsedMs: record.startedAt - record.createdAt,
    });
    if (record.route === "dedicated")
      record.cleanup = { status: "notRequested", detail: "The execution environment is active." };
    if (record.checkoutPaths.length > 0) record.hold = { state: "held" };
    this.touch(record);
  }

  private markUnknown(record: ExecutionRecord, detail: string): void {
    // A stop still waiting to be sent has no connection left to go out on.
    if (record.stopRequested !== null) record.stopDelivery ??= "notDelivered";
    record.status = "unknown";
    record.exitReason = detail;
    record.stdinClosed = true;
    this.closeOutput(record);
    this.touch(record);
  }

  private failStart(record: ExecutionRecord, code: string, message: string, missingCheckoutPath?: string): void {
    record.status = "failedToStart";
    record.startError = {
      code,
      message: boundErrorDetail(message),
      ...(missingCheckoutPath === undefined ? {} : { missingCheckoutPath }),
    };
    record.stdinClosed = true;
    this.closeOutput(record);
    record.resolveProcessDone();
    this.failQueuedInput(record, "The command did not start.");
    this.touch(record);
  }

  private driverFailed(record: ExecutionRecord, error: unknown): void {
    const reason = errorMessage(error);
    this.deps.logger.event("execution.driver_failed", { executionId: record.executionId, reason });
    if (record.status === "starting" || record.status === "running")
      this.markUnknown(record, `Internal failure: ${reason}`);
    if (record.route === "serverless" && record.checkoutPaths.length > 0 && record.cleanup.status !== "confirmed") {
      record.cleanup = {
        status: "unverified",
        detail: `An internal failure interrupted checkout cleanup: ${reason}`,
      };
      this.recordLedgerFailure(record, record.cleanup.detail);
      // The command may still be running; the monitor checks from the retry time.
      if (record.releaseReason === null) void this.enrolCheckout(record, "outcome_unknown", true);
    } else if (record.cleanup.status === "inProgress" || record.cleanup.status === "notRequested") {
      record.cleanup = { status: record.sandbox === null ? "notRequired" : "unverified", detail: reason };
    }
    // The driver will not reach finalization, so a pending durability would never settle.
    if (record.durability.status === "pending")
      record.durability = {
        status: "unverified",
        detail: "An internal failure interrupted finalization; the execution's writes could not be confirmed.",
      };
    if (record.route === "serverless" && record.status === "unknown") this.releaseUnknownAtDeadline(record);
    record.resolveProcessDone();
    this.touch(record);
  }

  /**
   * Release the slot when the record reaches a final state.
   *
   * @param record - Execution to settle; a still-pending durability becomes unverified and the slot is freed only when completion is confirmed
   */
  private finalize(record: ExecutionRecord): void {
    if (record.watchdog !== null) {
      clearTimeout(record.watchdog);
      record.watchdog = null;
    }
    if (record.durability.status === "pending")
      record.durability = { status: "unverified", detail: "Shared-disk finalization was not observed." };
    this.deps.logger.event("execution.finalized", {
      executionId: record.executionId,
      status: record.status,
      durability: record.durability.status,
      elapsedMs: Date.now() - record.createdAt,
    });
    if (this.over(record) && record.slotHeld) {
      record.slotHeld = false;
      record.completedAt = Date.now();
    }
    this.touch(record);
    this.enforceRecordLimit();
  }

  /**
   * An unknown serverless outcome still ends at the provider's deadline; free the slot then.
   *
   * @param record - Execution whose outcome is unknown; its slot is freed {@link UNKNOWN_SLOT_GRACE_MS} after its deadline
   */
  private releaseUnknownAtDeadline(record: ExecutionRecord): void {
    const timer = setTimeout(
      () => {
        // A record evidence has settled releases its slot through finalization, after its cleanup.
        if (record.slotHeld && record.status === "unknown") {
          record.slotHeld = false;
          record.completedAt = Date.now();
          this.touch(record);
        }
      },
      Math.max(0, record.deadlineAt - Date.now()) + UNKNOWN_SLOT_GRACE_MS,
    );
    timer.unref();
    this.touch(record);
  }

  /**
   * Look for the exit-status file of an execution whose outcome is unknown,
   * and settle it when the file is there. Probes run only before the deadline
   * plus {@link EVIDENCE_GRACE_MS}, at most once per
   * {@link EVIDENCE_PROBE_INTERVAL_MS}, and concurrent callers share one.
   * A probe that fails is logged and counts as no evidence.
   *
   * @param record - Execution to probe; anything not `unknown` is left alone
   * @param budgetMs - Longest the caller waits; a probe still running after it may settle the record later
   */
  private async probeEvidence(record: ExecutionRecord, budgetMs = EVIDENCE_BUDGET_MS): Promise<void> {
    const store = this.deps.exitStatus;
    // Another live instance probes and settles its own executions.
    if (store === undefined || record.status !== "unknown" || record.origin === "peer") return;
    const now = Date.now();
    if (now >= record.deadlineAt + EVIDENCE_GRACE_MS) return;
    let read = record.evidenceProbe;
    if (read === null) {
      if (now - record.evidenceProbedAt < EVIDENCE_PROBE_INTERVAL_MS) return;
      read = this.startEvidenceRead(store, record, true);
    }
    await withinBudget(read, budgetMs);
  }

  /**
   * Probe every given execution at once under one shared budget.
   *
   * @param records - Executions a call is about to report
   */
  private async probeAll(records: readonly ExecutionRecord[]): Promise<void> {
    const unknown = records.filter((record) => record.status === "unknown");
    if (unknown.length > 0) await Promise.all(unknown.map((record) => this.probeEvidence(record)));
  }

  /**
   * Read the exit-status file of a dedicated execution whose connection was
   * lost, once its environment has stopped, and take its exit code when the
   * file is there. Only a read issued after the stop can find what the stop
   * made final, so a probe in flight, begun before it, is waited for (its
   * file, if it found one, is as good as any) and then the file is read again.
   * That read is the record's shared probe, so probes started meanwhile join
   * it rather than read the file twice. Unlike a probe's, its settling leaves
   * finalization to the retirement while that is still in progress. A missing
   * file, a failed read or one slower than {@link EVIDENCE_BUDGET_MS} leaves
   * the outcome unknown; a later read may still settle it.
   *
   * @param record - Dedicated execution whose outcome is unknown
   */
  private async settleFromEvidence(record: ExecutionRecord): Promise<void> {
    const store = this.deps.exitStatus;
    if (store === undefined) return;
    const earlier = record.evidenceProbe;
    if (earlier !== null) await withinBudget(earlier, EVIDENCE_BUDGET_MS);
    if (record.status !== "unknown") return;
    // A probe started once the earlier read ended began after the stop too, so it is shared rather than repeated.
    const current = record.evidenceProbe;
    const read = current === null || current === earlier ? this.startEvidenceRead(store, record, false) : current;
    await withinBudget(read, EVIDENCE_BUDGET_MS);
  }

  /**
   * Start a read of an execution's exit-status file as its shared probe.
   *
   * @param store - Where the file is read
   * @param record - Execution whose outcome is unknown
   * @param finalize - Whether settling finalizes; false while a retirement in progress will
   * @returns The read, also held as the record's probe until it ends
   */
  private startEvidenceRead(store: ExitStatusStore, record: ExecutionRecord, finalize: boolean): Promise<void> {
    record.evidenceProbedAt = Date.now();
    const read: Promise<void> = this.readEvidence(store, record, finalize).finally(() => {
      // A read that outlived its budget may have been replaced by a later one, which stays the probe.
      if (record.evidenceProbe === read) record.evidenceProbe = null;
    });
    record.evidenceProbe = read;
    return read;
  }

  /**
   * Read an execution's exit-status file and settle it from what the file says.
   *
   * @param store - Where the file is read
   * @param record - Execution whose outcome is unknown
   * @param finalize - Whether settling also finalizes; false while a retirement in progress will
   */
  private async readEvidence(store: ExitStatusStore, record: ExecutionRecord, finalize = true): Promise<void> {
    let evidence: ExitStatus | null;
    try {
      evidence = await store.read(record.serverInstanceId, record.executionId);
    } catch (error) {
      this.deps.logger.event("execution.evidence_probe_failed", {
        executionId: record.executionId,
        reason: errorMessage(error),
      });
      return;
    }
    if (evidence === null || record.status !== "unknown") return;
    this.recordEvidenceExit(record, evidence, finalize);
  }

  /**
   * Settle an `unknown` execution from the exit-status file its command left.
   * The status becomes `exited` with the file's code and end time; the
   * durability stays unverified, since the file says nothing about the
   * commit; and the slot is released by {@link finalize}, so a held checkout
   * keeps it until its cleanup is confirmed. Once a dedicated environment's
   * stop has returned, the durability is the one that stop gives a command
   * that completed, so a file read too late for the retirement leaves the
   * record as a timely read would have.
   *
   * @param record - Execution whose outcome was unknown
   * @param evidence - The exit code and end time the file records
   * @param finalize - Whether to finalize now; false when a retirement in progress finalizes the record itself
   */
  private recordEvidenceExit(record: ExecutionRecord, evidence: ExitStatus, finalize: boolean): void {
    record.status = "exited";
    record.exitCode = evidence.exitCode;
    record.exitedAt = evidence.exitedAt;
    if (record.stopReason === "interrupted") record.stopReason = null;
    record.exitReason = signalExitReason(evidence.exitCode, record.commandSendsSignals);
    this.deps.logger.event("execution.resolved_from_evidence", {
      executionId: record.executionId,
      source: "exitStatusFile",
      exitCode: evidence.exitCode,
    });
    this.removeExitStatus(record);
    if (record.stopFlushed !== null) this.applyStopDurability(record, record.stopFlushed);
    // A retirement still in progress finalizes the record itself; one that has ended left that to this read.
    if (!finalize && record.retirement !== null) {
      this.touch(record);
      return;
    }
    record.resolveProcessDone();
    this.finalize(record);
  }

  /**
   * Delete an execution's exit-status file in the background, tracked so
   * shutdown can wait for it; a failure is logged and the sweep retries it.
   *
   * @param record - Execution whose file is no longer needed
   */
  private removeExitStatus(record: ExecutionRecord): void {
    const store = this.deps.exitStatus;
    if (store === undefined) return;
    const removal = this.deleteExitStatus(store, record).finally(() => {
      this.exitStatusRemovals.delete(removal);
    });
    this.exitStatusRemovals.add(removal);
  }

  private async deleteExitStatus(store: ExitStatusStore, record: ExecutionRecord): Promise<void> {
    try {
      const existed = await store.remove(record.serverInstanceId, record.executionId);
      this.deps.logger.event("execution.exit_status_removed", { executionId: record.executionId, existed });
    } catch (error) {
      this.deps.logger.event("execution.exit_status_remove_failed", {
        executionId: record.executionId,
        reason: errorMessage(error),
      });
    }
  }

  /** Delete exit-status files of any instance older than the retention, once per sweep interval. */
  private async sweepExitStatus(): Promise<void> {
    const store = this.deps.exitStatus;
    const now = Date.now();
    if (store === undefined || now - this.exitStatusSweptAt < EXIT_STATUS_SWEEP_INTERVAL_MS) return;
    this.exitStatusSweptAt = now;
    try {
      const removed = await store.sweep(this.deps.config.limits.retentionSeconds * 1000);
      if (removed > 0) this.deps.logger.event("execution.exit_status_swept", { removed });
    } catch (error) {
      this.deps.logger.event("execution.exit_status_sweep_failed", { reason: errorMessage(error) });
    }
  }

  /**
   * Whether the watchdog gave up on the execution while its driver was still awaiting the provider.
   *
   * @param record - Execution whose driver is resuming after an await
   * @returns True when the record was marked unknown in the meantime
   */
  private abandoned(record: ExecutionRecord): boolean {
    return record.status === "unknown";
  }

  private armServerlessWatchdog(record: ExecutionRecord, delayMs: number): void {
    record.watchdog = setTimeout(
      () => void this.serverlessOverdue(record).catch((error: unknown) => this.driverFailed(record, error)),
      delayMs,
    );
    record.watchdog.unref();
  }

  /**
   * Give up on a serverless execution the provider has neither started nor
   * ended well past its deadline. The provider's stream has no keepalive, so a
   * dead connection would otherwise hold the record and its slot forever.
   * Closing the connection stops the command if it is still running; its exit
   * was not observed, so the outcome is reported as unknown.
   *
   * @param record - Serverless execution whose watchdog fired
   */
  private async serverlessOverdue(record: ExecutionRecord): Promise<void> {
    record.watchdog = null;
    if (record.status !== "starting" && record.status !== "running") return;
    // The provider counts the budget from the moment the command starts, so a slow start moves its end.
    const expectedEnd = (record.startedAt ?? record.createdAt) + record.timeoutSeconds * 1000;
    const wait = expectedEnd + this.serverlessOverdueMs - Date.now();
    if (wait > 0) {
      this.armServerlessWatchdog(record, wait);
      return;
    }
    this.deps.logger.event("execution.overdue", { executionId: record.executionId, status: record.status });
    const started = record.status === "running";
    if (started) {
      // Stop it as any other stop request would; the driver reports the result when the stream ends.
      await this.stopServerless(record, "timeout");
      await Promise.race([record.processDone, sleep(this.killSettleMs)]);
      if (!this.abandonable(record)) return;
    }
    this.markUnknown(
      record,
      started
        ? "The provider reported no exit after the deadline and the stop was not confirmed; the connection was closed."
        : "The provider neither started nor refused the command by its deadline.",
    );
    record.stopReason = "timeout";
    record.durability = { status: "unverified", detail: "The execution's writes could not be confirmed." };
    if (record.checkoutPaths.length > 0 && record.cleanup.status !== "confirmed") {
      this.markServerlessCheckoutPending(record, "The provider did not confirm the stop; checkout cleanup is pending.");
      await this.enrolCheckout(record, "outcome_unknown", true);
    }
    record.resolveProcessDone();
    this.failQueuedInput(record, "The execution was given up on after its deadline.");
    this.releaseUnknownAtDeadline(record);
    void record.process?.disconnect().catch((error: unknown) =>
      this.deps.logger.event("execution.disconnect_failed", {
        executionId: record.executionId,
        reason: errorMessage(error),
      }),
    );
  }

  /**
   * Whether the driver has still not reported an end for the execution, so the watchdog must.
   *
   * @param record - Serverless execution the watchdog tried to stop
   * @returns True while the record is still starting or running
   */
  private abandonable(record: ExecutionRecord): boolean {
    return record.status === "starting" || record.status === "running";
  }

  /**
   * Ask the provider to stop a serverless command. A kill closes the stream,
   * which stops the command and its environment; no exit frame follows, so the
   * driver reports the stop when the stream ends. A request made before the
   * provider has returned the process is applied when it does.
   *
   * @param record - Serverless execution to stop
   * @param reason - Why it is stopped; the first reason recorded for an execution is kept
   */
  private async stopServerless(record: ExecutionRecord, reason: StopReason): Promise<void> {
    record.stopRequested ??= reason;
    // No provider endpoint cancels a serverless exec, so without its stream the stop cannot reach it.
    if (record.status === "unknown") record.stopDelivery ??= "notDelivered";
    this.touch(record);
    const process = record.process;
    if (process === null || record.status !== "running") return;
    record.kill ??= process.kill().then(
      () => {
        record.lastContactAt = Date.now();
        record.stopDelivery = "delivered";
        this.touch(record);
        return true;
      },
      (error: unknown) => {
        this.deps.logger.event("execution.kill_failed", {
          executionId: record.executionId,
          reason: errorMessage(error),
        });
        record.stopDelivery = "failed";
        this.touch(record);
        return false;
      },
    );
    await record.kill;
  }

  /**
   * Record the end of a serverless command whose kill the provider accepted.
   * No exit frame exists for it, so there is no exit code to report.
   *
   * @param record - Serverless execution whose stream ended after an accepted kill
   */
  private recordStopped(record: ExecutionRecord): void {
    record.status = "exited";
    record.exitedAt = Date.now();
    record.exitCode = null;
    record.stopReason = record.stopRequested;
    record.exitReason = "The command and its environment were stopped on request.";
    record.stdinClosed = true;
    record.durability = {
      status: "unverified",
      detail: "The command was stopped before completing; writes it had not flushed with fsync may be lost.",
    };
    this.failQueuedInput(record, "The execution was stopped before the input was delivered.");
    this.deps.logger.event("execution.exited", {
      executionId: record.executionId,
      status: "stopped",
      elapsedMs: record.exitedAt - record.createdAt,
      exitCode: record.exitCode,
      signal: null,
      exitReason: record.exitReason,
    });
    this.touch(record);
  }

  private deadlineReached(record: ExecutionRecord): void {
    record.watchdog = null;
    if (record.route !== "dedicated" || this.completionConfirmed(record)) return;
    this.deps.logger.event("execution.deadline", { executionId: record.executionId });
    void this.stopDedicated(record, "timeout");
  }

  private async stopDedicated(record: ExecutionRecord, reason: StopReason): Promise<void> {
    record.stopRequested ??= reason;
    // The provisioning loop applies a stop made before launch; one made after a lost launch has nothing to reach.
    if (record.process === null && record.status === "unknown") record.stopDelivery ??= "notDelivered";
    this.touch(record);
    const process = record.process;
    if (process !== null && (record.status === "running" || record.status === "unknown")) {
      try {
        await process.kill();
        record.lastContactAt = Date.now();
        record.stopDelivery = "delivered";
      } catch (error) {
        this.deps.logger.event("execution.kill_failed", {
          executionId: record.executionId,
          reason: errorMessage(error),
        });
        record.stopDelivery ??= "failed";
      }
      this.touch(record);
      await Promise.race([record.processDone, sleep(this.killSettleMs)]);
      if (record.status === "running") {
        // No exit frame arrived; stopping the environment ends the command.
        await process.disconnect().catch((error: unknown) =>
          this.deps.logger.event("execution.disconnect_failed", {
            executionId: record.executionId,
            reason: errorMessage(error),
          }),
        );
        await this.retire(record);
        // A stopped environment ends its command, whatever became of the kill; retirement changed the status.
        if ((record.status as ExecutionStatus) === "exited") {
          record.stopDelivery = "delivered";
          this.touch(record);
        }
      }
    }
  }

  // ── input ────────────────────────────────────────────────────────────────

  async writeStdin(input: WriteInput, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const calledAt = Date.now();
    const record = this.resolveHandle(input.executionId);
    if (record.origin !== null)
      throw new DomainError(
        "STDIN_CLOSED",
        "Standard input is closed: this execution belongs to another server instance, whose connection to it this instance does not hold.",
        { context: { executionId: record.executionId } },
      );
    const limits = this.deps.config.limits;
    const bytes = decodeContent(input.data, input.encoding);
    if (bytes.byteLength > limits.inputBytes)
      throw new DomainError("INVALID_ARGUMENT", `data exceeds ${limits.inputBytes} bytes.`);
    const fingerprint = fingerprintOf({
      data: Buffer.from(bytes).toString("base64"),
      closeStdin: input.closeStdin,
    });
    // The page starts where the response to this input can begin, unless the caller names an earlier position;
    // it waits for output past the current end either way.
    const transcript = record.transcript;
    const opened = input.cursor === undefined ? undefined : this.openCursor(record, input.cursor, "write");
    const position = opened === undefined ? transcript.latestPageStart(record.terminal) : opened.position;
    const start: PageOrigin = {
      position,
      wakeAt: input.cursor === undefined ? transcript.latest : position,
      removals: transcript.removalCount,
    };
    if (input.writeId !== undefined) {
      const existing = record.writes.get(input.writeId);
      if (existing !== undefined) {
        if (existing.fingerprint !== fingerprint)
          throw new DomainError("WRITE_CONFLICT", `writeId ${input.writeId} was used with different input.`, {
            context: { executionId: record.executionId },
          });
        return this.respondToWrite(
          record,
          existing,
          true,
          input,
          { ...start, calledAt, tailShownFrom: opened?.tailShownFrom },
          signal,
        );
      }
    }
    if (!record.stdinRequested)
      throw new DomainError("STDIN_UNAVAILABLE", "Standard input was not enabled for this execution.", {
        context: { executionId: record.executionId },
      });
    if (record.terminal && input.closeStdin)
      throw new DomainError(
        "TERMINAL_EOF_UNSUPPORTED",
        "A terminal cannot be closed like a pipe; no part of this write was sent.",
        { context: { executionId: record.executionId } },
      );
    if (record.stdinClosed)
      throw new DomainError("STDIN_CLOSED", "Standard input is closed for this execution.", {
        context: { executionId: record.executionId },
      });
    if (record.process === null) {
      if (
        record.pendingInputBytes + bytes.byteLength > limits.pendingInputBytesPerExecution ||
        this.globalPendingInput + bytes.byteLength > limits.pendingInputBytesGlobal
      )
        throw new DomainError(
          "CAPACITY_EXCEEDED",
          "Too much input is already queued for executions that have not started; nothing was queued.",
          { recovery: "Wait for the execution to start, then send the input." },
        );
    }
    const write: WriteRecord = {
      writeId: input.writeId ?? `wr-${randomBytes(8).toString("hex")}`,
      bytes,
      closeStdin: input.closeStdin,
      fingerprint,
      deliveryStatus: "queued",
      detail: "Queued for delivery.",
      settled: false,
    };
    record.writes.set(write.writeId, write);
    record.inputQueue.push(write);
    record.pendingInputBytes += bytes.byteLength;
    this.globalPendingInput += bytes.byteLength;
    if (input.closeStdin) record.stdinClosed = true;
    this.touch(record);
    void this.pumpInput(record);
    const deadline = Date.now() + WRITE_ACK_WAIT_MS;
    while (!write.settled && Date.now() < deadline)
      await this.waitFor(record, deadline - Date.now(), undefined, () => write.settled);
    this.trimWrites(record);
    return this.respondToWrite(
      record,
      write,
      false,
      input,
      { ...start, calledAt, tailShownFrom: opened?.tailShownFrom },
      signal,
    );
  }

  /**
   * Answer a write: once the input is handed off, wait as read_process does
   * for the program's response, then return the delivery result with a page.
   *
   * @param record - Execution that received the input
   * @param write - The write being reported, new or replayed
   * @param replayed - Whether a repeated writeId matched this write
   * @param input - The write_stdin arguments
   * @param start - Transcript position the page starts at, when the call began, and the cursor's tail mark
   * @param signal - Request abort signal; aborting ends only the wait
   * @returns The input result
   */
  private async respondToWrite(
    record: ExecutionRecord,
    write: WriteRecord,
    replayed: boolean,
    input: WriteInput,
    start: PageOrigin & { calledAt: number; tailShownFrom: number | undefined },
    signal: AbortSignal | undefined,
  ): Promise<Record<string, unknown>> {
    const waitSeconds = write.deliveryStatus === "handedOff" ? this.cappedWait(input.waitSeconds) : 0;
    const initialVersion = record.stateVersion;
    await this.collect(
      record,
      start.position,
      waitSeconds * 1000,
      input.maxOutputBytes,
      signal,
      () => this.stateWake(record, initialVersion),
      false,
      start.wakeAt,
    );
    const page: PageRequest = {
      position: record.transcript.rebase(start.position, start.removals),
      tail: false,
      reportSkipped: false,
      maxOutputBytes: input.maxOutputBytes,
      raw: input.raw,
      verbose: input.verbose,
      effectiveWait: waitSeconds,
      calledAt: start.calledAt,
      runFacts: false,
      tailPreview: false,
      viaCursor: input.cursor !== undefined,
      tailShownFrom: start.tailShownFrom,
    };
    return this.fittedPage(record, page, (fields) =>
      input.verbose
        ? {
            resultKind: "input",
            executionId: record.executionId,
            writeId: write.writeId,
            replayed,
            bytesAccepted: write.bytes.byteLength,
            closeStdin: write.closeStdin,
            deliveryStatus: write.deliveryStatus,
            detail: write.detail,
            ...this.summaryState(record),
            ...fields,
          }
        : {
            resultKind: "input",
            executionId: record.executionId,
            ...(record.label === null ? {} : { label: record.label }),
            writeId: write.writeId,
            deliveryStatus: write.deliveryStatus,
            ...(replayed ? { replayed: true } : {}),
            // Delivery details matter only when the input was not handed off.
            ...(write.deliveryStatus === "handedOff" ? {} : { detail: write.detail }),
            ...fields,
          },
    );
  }

  private async pumpInput(record: ExecutionRecord): Promise<void> {
    if (record.pumping || record.process === null) return;
    record.pumping = true;
    try {
      for (let write = record.inputQueue[0]; write !== undefined; write = record.inputQueue[0]) {
        const process = record.process;
        if (process === null) break;
        try {
          if (write.bytes.byteLength > 0) await process.sendInput(write.bytes);
          if (write.closeStdin) await process.closeStdin();
          record.lastContactAt = Date.now();
          this.persist(record);
          this.settleWrite(
            record,
            write,
            "handedOff",
            write.closeStdin
              ? "The input transport accepted the text and EOF; application processing is observed separately."
              : "The input transport accepted the text; application processing is observed separately.",
          );
        } catch (error) {
          const ended = record.status !== "running";
          this.settleWrite(
            record,
            write,
            ended ? "failed" : "indeterminate",
            ended
              ? "The execution ended before the input was delivered."
              : `Delivery could not be confirmed and will not be resent: ${errorMessage(error)}`,
          );
        }
      }
    } finally {
      record.pumping = false;
    }
  }

  private settleWrite(record: ExecutionRecord, write: WriteRecord, status: DeliveryStatus, detail: string): void {
    // The write in flight stays queued while it is sent, so an ending process may already have settled it.
    if (write.settled) return;
    const index = record.inputQueue.indexOf(write);
    if (index !== -1) record.inputQueue.splice(index, 1);
    record.pendingInputBytes -= write.bytes.byteLength;
    this.globalPendingInput -= write.bytes.byteLength;
    write.deliveryStatus = status;
    write.detail = detail;
    write.settled = true;
    this.notify(record);
  }

  private failQueuedInput(record: ExecutionRecord, detail: string): void {
    for (const write of [...record.inputQueue]) this.settleWrite(record, write, "failed", detail);
  }

  private trimWrites(record: ExecutionRecord): void {
    const settled = [...record.writes.values()].filter((write) => write.settled);
    for (const write of settled.slice(0, Math.max(0, settled.length - this.deps.config.limits.settledWriteIds)))
      record.writes.delete(write.writeId);
  }

  // ── observation ──────────────────────────────────────────────────────────

  async readProcess(
    input: ReadInput,
    signal?: AbortSignal,
    options: ReadOptions = {},
  ): Promise<Record<string, unknown>> {
    const calledAt = Date.now();
    const record = this.resolveHandle(input.executionId);
    if (input.cursor !== undefined && input.from !== undefined)
      throw new DomainError("INVALID_ARGUMENT", "cursor cannot be combined with from.");
    await this.probeEvidence(record);
    const untilExit = input.until === "exit";
    // Waiting for the end is for the result, so an unpositioned read returns the end of the output.
    const tail = input.from === "end" || (untilExit && input.cursor === undefined && input.from === undefined);
    const latestAtCall = record.transcript.latest;
    const removalsAtCall = record.transcript.removalCount;
    // A read that names no position returns only output new to the call and reports what came before it.
    const fromNow = input.cursor === undefined && input.from === undefined && !tail;
    // A tail read waits for output beyond what exists now, then reads the end as it stands on return;
    // a read from the start replays from the earliest retained byte; a read from now starts before any
    // character or terminal escape sequence the output has only begun.
    const opened = input.cursor === undefined ? undefined : this.openCursor(record, input.cursor, "read");
    const start =
      opened !== undefined
        ? opened.position
        : input.from === "start"
          ? record.transcript.earliest
          : tail
            ? latestAtCall
            : record.transcript.latestPageStart(record.terminal);
    // A cursor read wakes for unread output already past it; every other read waits for output new to this call.
    const wakeAt = input.cursor === undefined ? latestAtCall : start;
    // A record from another instance has no output and no state this instance can see change.
    const waitSeconds = record.origin === null ? this.cappedWait(input.waitSeconds) : 0;
    const initialVersion = record.stateVersion;
    if (untilExit) await this.waitFor(record, waitSeconds * 1000, signal, () => this.resting(record));
    else
      await this.collect(
        record,
        start,
        waitSeconds * 1000,
        input.maxOutputBytes,
        signal,
        () => this.stateWake(record, initialVersion),
        options.returnOnFirstOutput === true,
        wakeAt,
      );
    return this.view(record, {
      // Output removed while the call waited moves what follows it down.
      position: record.transcript.rebase(start, removalsAtCall),
      tail,
      reportSkipped: fromNow,
      maxOutputBytes: input.maxOutputBytes,
      raw: input.raw,
      verbose: input.verbose,
      effectiveWait: waitSeconds,
      calledAt,
      runFacts: options.runFacts === true,
      tailPreview: true,
      viaCursor: opened !== undefined,
      tailShownFrom: opened?.tailShownFrom,
    });
  }

  async terminateProcess(input: TerminateInput, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const calledAt = Date.now();
    const record = this.resolveHandle(input.executionId);
    if (input.cursor !== undefined && input.from !== undefined)
      throw new DomainError("INVALID_ARGUMENT", "cursor cannot be combined with from.");
    // Evidence first: a command its file shows ended has nothing left to stop.
    await this.probeEvidence(record);
    const opened = input.cursor === undefined ? undefined : this.openCursor(record, input.cursor, "terminate");
    const start = opened === undefined ? record.transcript.earliest : opened.position;
    const finished = record.status === "exited" || record.status === "failedToStart";
    const waitSeconds = record.origin === null ? this.cappedWait(input.waitSeconds) : 0;
    const awaitsCleanup = record.cleanup.status !== "confirmed";
    // An earlier instance's command lost its connection with that instance, so a stop reaches nothing; it is recorded.
    if (record.origin === "adopted") {
      if (!finished) {
        record.stopRequested ??= "user";
        record.stopDelivery ??= "notDelivered";
      }
    } else if (record.origin === null) this.requestStop(record);
    if (record.origin !== null) {
      // Nothing to wait for.
    } else if (record.route === "serverless") {
      if (!finished)
        // An execution whose outcome is unknown has no connection left to stop and will not change.
        await this.waitFor(
          record,
          waitSeconds * 1000,
          signal,
          () => this.completionConfirmed(record) || record.status === "unknown",
        );
    } else if (!finished || awaitsCleanup)
      await this.waitFor(record, waitSeconds * 1000, signal, () => this.over(record));
    const page: PageRequest = {
      position: start,
      // A stop reads the end of the output unless told where to read: the caller has usually seen the rest.
      tail: input.cursor === undefined && input.from !== "start",
      reportSkipped: false,
      maxOutputBytes: input.maxOutputBytes,
      raw: input.raw,
      verbose: input.verbose,
      effectiveWait: waitSeconds,
      calledAt,
      runFacts: false,
      tailPreview: true,
      viaCursor: opened !== undefined,
      tailShownFrom: opened?.tailShownFrom,
    };
    if (record.origin !== "peer" || finished) return this.view(record, page);
    // Another live instance runs this command and alone can stop it. This result says the stop was not
    // delivered, but the record, which mirrors that instance's file, is left as it is for later reads.
    const kept = { stopRequested: record.stopRequested, stopDelivery: record.stopDelivery };
    record.stopRequested = "user";
    record.stopDelivery = "notDelivered";
    try {
      return this.view(record, page);
    } finally {
      record.stopRequested = kept.stopRequested;
      record.stopDelivery = kept.stopDelivery;
    }
  }

  /**
   * Whether a record is another live instance's execution that has not ended.
   *
   * @param record - Execution to classify
   * @returns True for a peer's starting or running execution
   */
  private peerInProgress(record: ExecutionRecord): boolean {
    return record.origin === "peer" && (record.status === "starting" || record.status === "running");
  }

  /**
   * Ask for an execution to stop on the user's request, without waiting: a
   * serverless command not yet finished (an `unknown` one included) is
   * killed, a dedicated one not yet finished is killed and its environment
   * stopped, and a finished dedicated one whose cleanup is unverified or
   * failed is retired again. A finished serverless command, or a dedicated
   * one with confirmed cleanup, needs nothing.
   *
   * @param record - Execution to stop
   */
  private requestStop(record: ExecutionRecord): void {
    const finished = record.status === "exited" || record.status === "failedToStart";
    if (record.route === "serverless") {
      if (!finished) void this.stopServerless(record, "user");
    } else if (!finished) void this.stopDedicated(record, "user");
    else if (record.cleanup.status === "unverified" || record.cleanup.status === "failed") void this.retire(record);
  }

  async listProcesses(input: ListInput): Promise<Record<string, unknown>> {
    // Loaded on demand: the contract hash needs zod and the contracts, which the shell never uses.
    const contract = input.includeServerInfo ? (await import("./contract-version.js")).contractVersion() : undefined;
    const holds = input.includeCheckouts ? await this.listCheckouts() : undefined;
    this.expireRecords();
    let operation: Record<string, unknown> | null = null;
    const executions: Record<string, unknown>[] = [];
    let continuationToken: string | null = null;
    const entry = (record: ExecutionRecord): Record<string, unknown> =>
      input.verbose ? this.summary(record) : this.listEntry(record);
    const limit = this.deps.config.limits.resultBytes;
    const fixed = {
      resultKind: "listing",
      serverInstanceId: this.deps.instanceId,
      ...(contract !== undefined ? this.serverInfo(contract) : {}),
    };
    if (input.operationId !== undefined) {
      const executionId = this.operations.get(input.operationId);
      const record =
        (executionId === undefined ? undefined : this.records.get(executionId)) ??
        this.syncGhosts()
          .filter((ghost) => ghost.operationId === input.operationId)
          .sort((a, b) => b.createdAt - a.createdAt)[0];
      if (record !== undefined) await this.probeAll([record]);
      operation =
        record !== undefined
          ? { operationId: input.operationId, status: "found", execution: entry(record) }
          : {
              operationId: input.operationId,
              status: this.tombstones.has(input.operationId) ? "expired" : "notFound",
            };
      const result = this.withCheckouts({ ...fixed, executions, operation }, holds);
      if (renderedBytes(result) > limit)
        throw new DomainError("RESOURCE_UNAVAILABLE", `The operation result exceeds the ${limit}-byte result limit.`, {
          recovery: "Raise resultBytes, or request a non-verbose result.",
        });
      return result;
    }
    const label = input.label;
    const query = JSON.stringify([input.includeCompleted, input.limit, label ?? null]);
    const after =
      input.continuationToken === undefined
        ? -1
        : this.listings.resolve("list_processes", query, input.continuationToken);
    const labelled = [...this.records.values(), ...this.syncGhosts()].filter(
      (record) => label === undefined || record.label === label,
    );
    // Settled before the filter runs, so a record its evidence finishes is listed as what it now is.
    await this.probeAll(labelled);
    // Other instances' records are history to this one: listed only with includeCompleted.
    const listed = (record: ExecutionRecord): boolean =>
      input.includeCompleted ||
      (record.origin === null && (!this.completionConfirmed(record) || record.slotHeld)) ||
      // A checkout still releasing is listed whoever ran it, including an earlier instance whose ledger this one inherited.
      this.stillHolding(record);
    // Counted over every retained record the label filter keeps, so each page says what includeCompleted leaves out.
    // Another live instance's run in progress is not completed: it is left out of the count.
    const hiddenCompleted = labelled.filter((record) => !listed(record) && !this.peerInProgress(record)).length;
    const hidden = hiddenCompleted > 0 ? { hiddenCompleted } : {};
    const candidates = labelled
      .filter(listed)
      .map((record) => ({ record, order: this.orderOf(record) }))
      .filter(({ order }) => order > after)
      .sort((a, b) => a.order - b.order);
    // Reserve room for the envelope and a conservative continuation token.
    // The empty skeleton's header says "none"; a populated page's says how
    // many are listed, which is widest at the requested limit, and adds one
    // rendered entry block per record.
    const skeleton = {
      ...fixed,
      ...hidden,
      executions: [],
      // Holder entries are trimmed to fit after the executions, so only their empty block is reserved.
      ...(holds === undefined ? {} : { checkouts: emptiedCheckouts(holds) }),
      continuationToken: TOKEN_PLACEHOLDER,
    };
    const baseBytes = renderedBytes(skeleton);
    const entryBudget =
      limit -
      baseBytes +
      textBytes(renderListingHeader(this.deps.instanceId, 0, hiddenCompleted)) -
      textBytes(renderListingHeader(this.deps.instanceId, input.limit, hiddenCompleted));
    let used = 0;
    while (executions.length < input.limit && executions.length < candidates.length) {
      const candidate = candidates[executions.length];
      if (candidate === undefined) break;
      const serialized = entry(candidate.record);
      const cost = textBytes(renderListingEntry(serialized)) + 1;
      if (executions.length === 0 && cost > entryBudget)
        throw new DomainError("RESOURCE_UNAVAILABLE", `One execution record exceeds the ${limit}-byte result limit.`, {
          recovery: "Raise resultBytes, or request a non-verbose result.",
        });
      if (used + cost > entryBudget) break;
      executions.push(serialized);
      used += cost;
    }
    const last = candidates[executions.length - 1];
    if (candidates.length > executions.length && last !== undefined)
      continuationToken = this.listings.issue("list_processes", query, last.order);
    const result = this.withCheckouts(
      {
        ...fixed,
        ...hidden,
        executions,
        ...(continuationToken === null ? {} : { continuationToken }),
      },
      holds,
    );
    if (renderedBytes(result) > limit)
      throw new DomainError("RESOURCE_UNAVAILABLE", `The listing exceeds the ${limit}-byte result limit.`, {
        recovery: "Raise resultBytes, or request a non-verbose result.",
      });
    return result;
  }

  /**
   * Every checkout hold Archil lists on the disk, sorted by path, each with
   * its holder as {@link attributeClients} decides it, a label for an
   * unattributed disk-root entry, or otherwise another client. One listing,
   * bounded like the conflict listing.
   *
   * @returns The listed holds before the cap, or why the listing is unavailable
   */
  private async listCheckouts(): Promise<CheckoutListing> {
    const backend = this.deps.delegations;
    if (backend === undefined)
      return { status: "unavailable", reason: "the host delegation listing is unavailable to this server" };
    let listed: Delegation[];
    try {
      listed = await withTimeout(backend.list(), CONFLICT_LISTING_MS);
    } catch (error) {
      return { status: "unavailable", reason: boundErrorDetail(errorMessage(error)) };
    }
    const owners = this.attributeClients(listed);
    const writing = this.serverlessRunning();
    const entries = listed.map((delegation) => {
      const path = delegationDisplayPath(delegation);
      const state = delegationState(delegation);
      const owner = owners.get(delegation.clientId);
      let holder: ListedCheckoutHolder = "another client";
      if (owner !== undefined)
        holder = { executionId: owner.executionId, ...(owner.label === null ? {} : { label: owner.label }) };
      else if (isDiskRootDelegation(delegation.path))
        holder = writing ? "this server's running executions" : "implicit mount-root delegation";
      return { path, state, holder };
    });
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const shown = entries.slice(0, CHECKOUTS_SHOWN);
    return { status: "listed", entries: shown, more: entries.length - shown.length };
  }

  /**
   * The clients this server can attribute to one of its executions in a
   * listing: by evidence (delegations observed at start, or a start
   * failure's requester), including executions whose release is still being
   * checked; otherwise by an active entry exactly at a checkout path of a
   * running serverless execution, whose start succeeding proves the checkout
   * granted and exclusive. A dedicated execution is running while its guest
   * may still queue for the checkout, so only evidence credits it; an entry
   * beneath a checked-out path is not credited, since nested exclusivity was
   * never measured. A pending entry is queued, not granted, and an orphaned
   * one has lost its client, so neither attributes by path, and neither does
   * the disk root, which every writing mount may take.
   *
   * @param listed - One delegation listing
   * @returns The owning execution's ID and label, by client ID
   */
  private attributeClients(listed: readonly Delegation[]): Map<string, { executionId: string; label: string | null }> {
    const owners = new Map<string, { executionId: string; label: string | null }>();
    for (const descriptor of this.releases?.descriptors() ?? [])
      for (const clientId of descriptor.ownedClientIds)
        owners.set(clientId, { executionId: descriptor.executionId, label: descriptor.label });
    const running: ExecutionRecord[] = [];
    for (const record of this.records.values()) {
      const owned = new Set(record.delegationIds.map((delegation) => delegation.clientId));
      if (record.requesterClientId !== null) owned.add(record.requesterClientId);
      for (const clientId of owned) owners.set(clientId, { executionId: record.executionId, label: record.label });
      if (record.route === "serverless" && record.status === "running" && record.checkoutPaths.length > 0)
        running.push(record);
    }
    for (const delegation of listed) {
      if (owners.has(delegation.clientId) || delegation.isPending || delegation.isOrphaned) continue;
      const canonical = delegationWorkspacePath(delegation.path);
      if (canonical === undefined || isDiskRootDelegation(delegation.path)) continue;
      const runner = running.find((record) => record.checkoutPaths.includes(canonical));
      if (runner !== undefined)
        owners.set(delegation.clientId, { executionId: runner.executionId, label: runner.label });
    }
    return owners;
  }

  /**
   * Whether a serverless execution of this server is running, whose mount
   * may hold the implicit root delegation a writing mount takes.
   *
   * @param except - An execution not to count, such as the one being reported on
   * @returns True when one is running
   */
  private serverlessRunning(except?: ExecutionRecord): boolean {
    for (const record of this.records.values())
      if (record !== except && record.route === "serverless" && record.status === "running") return true;
    return false;
  }

  /**
   * Whether a finished execution may still hold its checkout: its hold is
   * `releasing` or `releaseUnconfirmed`, so the default listing keeps it.
   *
   * @param record - Execution to check
   * @returns True while the release is unconfirmed
   */
  private stillHolding(record: ExecutionRecord): boolean {
    const state = (record.hold ?? this.releases?.hold(record.executionId))?.state;
    return state === "releasing" || state === "releaseUnconfirmed";
  }

  /**
   * Add the holder listing to a `list_processes` result, trimming its entries
   * (and counting them in `more`) until the result fits its byte budget; the
   * object itself is never dropped.
   *
   * @param result - The listing without holds
   * @param holds - The holds to add, or undefined without `includeCheckouts`
   * @returns The result with `checkouts` when requested
   */
  private withCheckouts(result: Record<string, unknown>, holds: CheckoutListing | undefined): Record<string, unknown> {
    if (holds === undefined) return result;
    if (holds.status !== "listed") return { ...result, checkouts: holds };
    const limit = this.deps.config.limits.resultBytes;
    const entries = [...holds.entries];
    let fitted = { ...result, checkouts: { ...holds, entries } };
    while (entries.length > 0 && renderedBytes(fitted) > limit) {
      entries.pop();
      fitted = {
        ...result,
        checkouts: {
          status: "listed",
          entries: [...entries],
          more: holds.more + holds.entries.length - entries.length,
        },
      };
    }
    return fitted;
  }

  /**
   * What `list_processes` reports about the server with `includeServerInfo`.
   *
   * @param contract - The contract version of the published tools
   * @returns The workspace root, contract version, defaults for new commands, capabilities and limits
   */
  private serverInfo(contract: string): Record<string, unknown> {
    const { config } = this.deps;
    const limits: Record<(typeof SERVER_LIMIT_NAMES)[number], number> = {
      maxConcurrentExecutions: config.maxConcurrentExecutions,
      activeExecutions: [...this.records.values()].filter((record) => record.slotHeld).length,
      maxWaitSeconds: config.maxWaitSeconds,
      initialObservationSeconds: this.initialWindowSeconds(),
      commandBytes: config.limits.commandBytes,
      envEntries: config.limits.envEntries,
      envBytes: config.limits.envBytes,
      outputDefaultBytes: config.limits.outputDefaultBytes,
      outputMaxBytes: config.limits.outputMaxBytes,
      resultBytes: config.limits.resultBytes,
      inputBytes: config.limits.inputBytes,
      fileBytes: config.limits.fileBytes,
      listingResults: config.limits.listingResults,
      globScanEntries: config.limits.globScanEntries,
      completedRecords: config.limits.completedRecords,
      retentionSeconds: config.limits.retentionSeconds,
      transcriptBytesPerExecution: config.limits.transcriptBytesPerExecution,
    };
    return {
      workspaceRoot: WORKSPACE_ROOT,
      contract,
      defaults: {
        cwd: config.workdir,
        toolsDir: config.toolsDir,
        vcpuCount: config.vcpuCount,
        memSizeMib: config.memSizeMib,
        timeoutSeconds: config.timeoutSeconds,
        image: config.image.kind === "baseImage" ? { baseImage: config.image.ref } : { imageId: config.image.id },
        user:
          config.commandUser === undefined
            ? "root"
            : `${String(config.commandUser.uid)}:${String(config.commandUser.gid)}`,
      },
      capabilities: {
        stdin: true,
        terminal: { supported: true, cols: 80, rows: 24 },
      },
      limits,
    };
  }

  private readonly orders = new WeakMap<ExecutionRecord, number>();

  private orderOf(record: ExecutionRecord): number {
    let order = this.orders.get(record);
    if (order === undefined) {
      order = ++this.sequence;
      this.orders.set(record, order);
    }
    return order;
  }

  // ── views ────────────────────────────────────────────────────────────────

  /**
   * An execution result: the compact form, or with `verbose` the full record.
   *
   * @param record - Execution being reported
   * @param page - The output page and form requested
   * @param replayed - For exec_command, whether an operationId matched an existing execution
   * @returns The execution result
   */
  private view(record: ExecutionRecord, page: PageRequest, replayed?: boolean): Record<string, unknown> {
    return this.fittedPage(record, page, (fields) =>
      page.verbose
        ? {
            ...this.summary(record),
            ...(replayed === undefined ? {} : { replayed }),
            ...fields,
          }
        : {
            resultKind: "execution",
            executionId: record.executionId,
            ...(record.label === null ? {} : { label: record.label }),
            ...(replayed === true ? { replayed: true } : {}),
            ...fields,
          },
    );
  }

  /**
   * Build a page whose rendered plain-text result fits `limits.resultBytes`.
   * Metadata is fixed, so when the requested output is too large the page
   * takes the most raw output bytes that still fit; a cursor then continues
   * from where the returned page ends. Nothing is dropped inside a page.
   *
   * @param record - Execution being reported
   * @param request - Requested page and form
   * @param assemble - Wraps the page fields in the result's other fixed fields
   * @returns The largest page that fits the result budget
   * @throws {DomainError} RESOURCE_UNAVAILABLE when even the fixed metadata exceeds the budget
   */
  private fittedPage(
    record: ExecutionRecord,
    request: PageRequest,
    assemble: (fields: Record<string, unknown>) => Record<string, unknown>,
  ): Record<string, unknown> {
    const limit = this.deps.config.limits.resultBytes;
    const build = (maxOutputBytes: number): Record<string, unknown> =>
      assemble(
        this.pageFields(record, maxOutputBytes === request.maxOutputBytes ? request : { ...request, maxOutputBytes }),
      );
    const full = build(request.maxOutputBytes);
    if (renderedBytes(full) <= limit) return full;
    const empty = build(0);
    if (renderedBytes(empty) > limit)
      throw new DomainError(
        "RESOURCE_UNAVAILABLE",
        `The metadata of ${record.executionId} exceeds the ${limit}-byte result limit.`,
        { recovery: "Raise resultBytes, or request a non-verbose result." },
      );
    let low = 0;
    let high = request.maxOutputBytes;
    let best = empty;
    let bestBytes = 0;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = middle === 0 ? empty : build(middle);
      if (renderedBytes(candidate) <= limit) {
        best = candidate;
        bestBytes = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    const remaining =
      request.tail === true
        ? record.transcript.retainedBytes > 0
        : record.transcript.latest > Math.max(request.position, record.transcript.earliest);
    if (request.maxOutputBytes > 0 && remaining && bestBytes === 0)
      throw new DomainError(
        "RESOURCE_UNAVAILABLE",
        `The ${limit}-byte result limit cannot fit any output from ${record.executionId}.`,
        { recovery: "Raise resultBytes, or request a non-verbose result." },
      );
    return best;
  }

  /**
   * The state and output fields of a result. The compact form keeps what a
   * caller acts on ({@link compactState}), small fields first and the output
   * last. The verbose form adds every cursor and the page's raw byte count to the
   * summary fields the caller merges in.
   *
   * @param record - Execution being reported
   * @param request - The output page and form requested
   * @returns Fields in their published order
   */
  private pageFields(record: ExecutionRecord, request: PageRequest): Record<string, unknown> {
    const transcript = record.transcript;
    const position = request.tail
      ? transcript.tailStart(request.maxOutputBytes)
      : Math.min(Math.max(request.position, transcript.earliest), transcript.latest);
    const page = this.readPage(record, position, request.maxOutputBytes, request.raw);
    // The position is clamped into the retained output, so output evicted during a wait counts as zero here.
    const skipped = request.tail || request.reportSkipped ? { skippedBytes: position - transcript.earliest } : {};
    if (request.verbose) {
      // A page that ends before the retained end leaves output the caller has not seen; say how much.
      const unread = transcript.latest > page.next ? { unreadBytes: transcript.latest - page.next } : {};
      return {
        readFromCursor: this.cursor(record, position),
        nextCursor: this.cursor(record, page.next, request.tailShownFrom),
        earliestCursor: this.cursor(record, transcript.earliest),
        latestCursor: this.cursor(record, transcript.latest),
        outputBytes: page.bytes,
        ...skipped,
        ...unread,
        hasMoreOutput: transcript.latest > page.next,
        effectiveWaitSeconds: request.effectiveWait,
        observationComplete: this.completionConfirmed(record) && page.next >= transcript.latest,
        output: page.events,
      };
    }
    const preview = this.tailPreview(record, request, position, page);
    const head = preview?.head ?? page;
    const live = record.status === "starting" || record.status === "running";
    // Bytes after this page that the tail preview the caller's cursor names already showed.
    const shownBefore =
      preview === undefined && request.tailShownFrom !== undefined && transcript.latest > head.next
        ? Math.max(0, transcript.latest - Math.max(head.next, request.tailShownFrom))
        : 0;
    // The next cursor remembers a tail this result carried, or one an earlier result on the way carried.
    const tailMark = preview === undefined ? request.tailShownFrom : Number(preview.tail.from);
    return {
      ...this.compactState(record),
      ...(request.runFacts ? { operationId: record.operationId, ...this.resourcesOf(record) } : {}),
      ...(live ? { waitedSeconds: tenths(Date.now() - request.calledAt) } : {}),
      ...skipped,
      ...(transcript.latest > head.next ? { unreadBytes: transcript.latest - head.next } : {}),
      ...(shownBefore > 0 ? { unreadShownBefore: shownBefore } : {}),
      shownFrom: position,
      shownTo: head.next,
      outputEnd: transcript.latest,
      outputStart: transcript.earliest,
      hasMoreOutput: transcript.latest > head.next,
      nextCursor: this.cursor(record, head.next, tailMark),
      output: mergeEvents(head.events),
      ...(preview === undefined ? {} : { tail: preview.tail }),
    };
  }

  /**
   * Split a first look at an ended run's output into a shorter head page and
   * the end of the output, when the full page leaves bytes unread. A first
   * look is a cursor read whose cursor carries no tail mark (no result on
   * the caller's way to it showed a tail), or, without a cursor, a page from
   * the earliest retained byte (exec_command's first page, `from: "start"`).
   * The mark lives in the cursor, not the record, so concurrent callers never
   * share it. The tail
   * starts at a whole line after the head, and is carried only when it
   * reaches the end of the output with a gap before it; otherwise the full
   * page is returned as it is. The cursor stays with the head.
   *
   * @param record - Execution being reported
   * @param request - The compact page requested
   * @param position - Where the page starts
   * @param full - The page read with the full `maxOutputBytes`
   * @returns The head page and the tail, or undefined when no tail is carried
   */
  private tailPreview(
    record: ExecutionRecord,
    request: PageRequest,
    position: number,
    full: TranscriptPage,
  ): { head: TranscriptPage; tail: Record<string, unknown> } | undefined {
    const transcript = record.transcript;
    if (request.tail || request.reportSkipped || !request.tailPreview || !this.ended(record)) return undefined;
    const firstLook = request.viaCursor ? request.tailShownFrom === undefined : position <= transcript.earliest;
    if (!firstLook || full.next >= transcript.latest) return undefined;
    const tailBytes = Math.min(TAIL_MAX_BYTES, Math.floor(request.maxOutputBytes / 4));
    if (tailBytes < TAIL_MIN_BYTES) return undefined;
    const head = this.readPage(record, position, request.maxOutputBytes - tailBytes, request.raw);
    const from = Math.max(transcript.tailStart(tailBytes), head.next);
    // Without a gap the full page already reaches as far as a tail would begin.
    if (from <= head.next) return undefined;
    const tail = this.readPage(record, from, transcript.latest - from, request.raw);
    // A tail the event limit cut short would not be the end of the output.
    if (tail.next < transcript.latest) return undefined;
    const last = mergeEvents(head.events).at(-1);
    return {
      head,
      tail: {
        from,
        to: tail.next,
        output: mergeEvents(tail.events),
        lineBreakAdded: last !== undefined && !last.data.endsWith("\n"),
      },
    };
  }

  /**
   * A default `list_processes` entry: the execution's identity, then the same
   * state fields as a compact page.
   *
   * @param record - Execution being listed
   * @returns Fields in their published order
   */
  private listEntry(record: ExecutionRecord): Record<string, unknown> {
    return {
      executionId: record.executionId,
      ...(record.label === null ? {} : { label: record.label }),
      ...(record.origin === null ? { commandSummary: record.commandSummary } : {}),
      ...this.compactState(record),
      operationId: record.operationId,
      ...this.resourcesOf(record),
    };
  }

  /**
   * Whether the caller set the operationId, which decides whether rejoining
   * with it or checking side effects is the step before a rerun.
   *
   * @param record - Execution being reported
   * @returns `operationIdSet` for this instance's executions; nothing for another instance's record
   */
  private operationIdSetOf(record: ExecutionRecord): { operationIdSet?: boolean } {
    return record.operationIdSet === null ? {} : { operationIdSet: record.operationIdSet };
  }

  /**
   * The resources a run got, which a record from another instance does not carry.
   *
   * @param record - Execution being reported
   * @returns `resources` for this instance's executions; nothing otherwise
   */
  private resourcesOf(record: ExecutionRecord): { resources?: { vcpuCount: number; memSizeMib: number } } {
    return record.origin === null ? { resources: { vcpuCount: record.vcpuCount, memSizeMib: record.memSizeMib } } : {};
  }

  /**
   * What marks a record read from the registry: it came from an earlier instance, and none of its output is here.
   *
   * @param record - Execution being reported
   * @returns `earlierInstance` for an adopted record and `outputRetained: false` for any registry record; nothing for this instance's own
   */
  private originFields(record: ExecutionRecord): { earlierInstance?: true; outputRetained?: false } {
    if (record.origin === null) return {};
    return { ...(record.origin === "adopted" ? { earlierInstance: true as const } : {}), outputRetained: false };
  }

  /**
   * The state fields of compact results: outcome, stop, failure, input, time
   * and output size. Cleanup and durability appear only while they are short
   * of their expected outcome.
   *
   * @param record - Execution being reported
   * @returns Fields in their published order
   */
  private compactState(record: ExecutionRecord): Record<string, unknown> {
    const transcript = record.transcript;
    const ended = this.ended(record);
    const cleanupNotable =
      record.cleanup.status === "inProgress" ||
      record.cleanup.status === "unverified" ||
      record.cleanup.status === "failed" ||
      (record.cleanup.status === "notRequested" && ended);
    const durabilityNotable =
      record.durability.status === "unverified" ||
      record.durability.status === "failed" ||
      (record.durability.status === "pending" && ended);
    const loss = transcript.loss;
    const startingFor = this.slowStartSeconds(record);
    const quietSince = record.lastOutputAt || record.startedAt || record.createdAt;
    return {
      status: record.status,
      exitCode: record.exitCode,
      ...this.originFields(record),
      // A stop is shown only once it is known whether it reached the command.
      ...(record.stopRequested === null || record.stopDelivery === null
        ? {}
        : { stopRequested: record.stopRequested, stopDelivery: record.stopDelivery }),
      ...(record.stopReason === null ? {} : { stopReason: record.stopReason }),
      ...(this.timeoutReached(record) ? { timeoutReached: true } : {}),
      ...(record.startError === null ? {} : { startError: { ...record.startError } }),
      ...((record.status === "unknown" ||
        record.exitCode === SIGNALLED_EXIT_CODE ||
        signalNameOf(record.exitCode) !== null) &&
      record.exitReason !== null
        ? { exitReason: record.exitReason }
        : {}),
      // An unknown outcome names the lookup to make before running the command again.
      ...(record.status === "unknown" ? { operationId: record.operationId, ...this.operationIdSetOf(record) } : {}),
      ...(record.stdinRequested ? { stdinOpen: this.stdinOpen(record) } : {}),
      elapsedSeconds: this.elapsedSeconds(record),
      ...this.contactGap(record),
      ...(record.status === "running" && record.origin === null
        ? { quietSeconds: tenths(Date.now() - quietSince), outputSeen: record.lastOutputAt > 0 }
        : {}),
      ...(startingFor === undefined ? {} : { startingForSeconds: startingFor }),
      ...(cleanupNotable ? { cleanup: { ...record.cleanup } } : {}),
      ...(durabilityNotable ? { durability: { ...record.durability } } : {}),
      ...this.checkoutState(record),
      ...(loss === null ? {} : { outputLoss: loss }),
      totalOutputBytes: transcript.retainedBytes,
      ...(this.resting(record) ? { resting: true } : {}),
    };
  }

  /**
   * Read one page of output. Unless `raw` is set, terminal output is
   * cleaned, and an escape sequence cut off by the end of the page is left for
   * the next page, so the cursor stops before it; other output keeps only the
   * final state of each line a progress display redraws with carriage returns.
   *
   * @param record - Execution whose transcript is read
   * @param position - Transcript position to start at
   * @param maxBytes - Most raw bytes the page covers
   * @param raw - Return terminal output as received
   * @returns The page; its byte count and next position always refer to raw output
   */
  private readPage(record: ExecutionRecord, position: number, maxBytes: number, raw: boolean): TranscriptPage {
    const transcript = record.transcript;
    const page = transcript.read(position, maxBytes, this.deps.config.limits.outputEventsPerPage);
    const first = page.events[0];
    if (raw || first === undefined) return page;
    if (!record.terminal) return { ...page, events: collapseRedraws(page.events) };
    const text = page.events.map((event) => event.data).join("");
    // Nothing can complete a sequence at the end of closed, fully read output.
    const complete = transcript.closed && page.next >= transcript.latest;
    let cleaned = cleanTerminalText(text, complete);
    let held = cleaned.heldBack === 0 ? 0 : Buffer.byteLength(text.slice(text.length - cleaned.heldBack), "utf8");
    // A page that is only an incomplete sequence still reaching the end of open output comes back empty, its
    // cursor before the sequence, so a later read gets it whole. Once the output has ended, or when the page
    // budget rather than missing output cut it, holding it back would leave the cursor stuck where it is.
    if (held >= page.bytes && (transcript.closed || page.next < transcript.latest)) {
      cleaned = cleanTerminalText(text, true);
      held = 0;
    }
    return {
      events: cleaned.text === "" ? [] : [{ ...first, data: cleaned.text }],
      bytes: page.bytes - held,
      next: page.next - held,
    };
  }

  /**
   * Every field of an execution record without its output page, as
   * `list_processes` and verbose results report it.
   *
   * @param record - Execution being reported
   * @returns The summary, beginning with resultKind and executionId
   */
  private summary(record: ExecutionRecord): Record<string, unknown> {
    return { resultKind: "execution", executionId: record.executionId, ...this.summaryState(record) };
  }

  private summaryState(record: ExecutionRecord): Record<string, unknown> {
    const expiresAt =
      record.completedAt === null ? null : record.completedAt + this.deps.config.limits.retentionSeconds * 1000;
    const loss: OutputLoss | null = record.transcript.loss;
    const startingFor = this.slowStartSeconds(record);
    return {
      operationId: record.operationId,
      ...(record.status === "unknown" ? this.operationIdSetOf(record) : {}),
      serverInstanceId: record.serverInstanceId,
      accepted: true,
      status: record.status,
      ...this.originFields(record),
      label: record.label,
      ...(record.origin === null ? { commandSummary: record.commandSummary, cwd: record.cwd } : {}),
      ...this.resourcesOf(record),
      createdAt: iso(record.createdAt),
      startedAt: iso(record.startedAt),
      exitedAt: iso(record.exitedAt),
      deadlineAt: iso(record.deadlineAt),
      lastContactAt: iso(record.lastContactAt),
      elapsedSeconds: this.elapsedSeconds(record),
      ...this.contactGap(record),
      ...(startingFor === undefined ? {} : { startingForSeconds: startingFor }),
      timeoutSeconds: record.timeoutSeconds,
      timeoutReached: this.timeoutReached(record),
      stopRequested: record.stopRequested,
      stopDelivery: record.stopDelivery,
      stopReason: record.stopReason,
      exitCode: record.exitCode,
      signal: null,
      exitReason: record.exitReason,
      startError: record.startError,
      stdinOpen: this.stdinOpen(record),
      terminal: record.terminal,
      outputClosed: record.transcript.closed,
      totalOutputBytes: record.transcript.retainedBytes,
      outputLoss: loss,
      invalidUtf8Observed: record.transcript.invalidUtf8Observed,
      cleanup: { ...record.cleanup },
      durability: { ...record.durability },
      ...this.checkoutState(record),
      completionConfirmed: this.completionConfirmed(record),
      retention: {
        targetSeconds: this.deps.config.limits.retentionSeconds,
        expiresAt: iso(expiresAt),
        expired: false,
      },
    };
  }

  /**
   * The `checkout` field of an execution that requested checkout paths.
   *
   * @param record - Execution being reported
   * @returns `{ checkout: { paths, hold? } }`, or nothing without checkout paths
   */
  private checkoutState(record: ExecutionRecord): Record<string, unknown> {
    if (record.checkoutPaths.length === 0) return {};
    const hold = record.hold ?? this.releases?.hold(record.executionId);
    return { checkout: { paths: [...record.checkoutPaths], ...(hold === undefined || hold === null ? {} : { hold }) } };
  }

  private stdinOpen(record: ExecutionRecord): boolean {
    return (
      record.stdinRequested && !record.stdinClosed && (record.status === "starting" || record.status === "running")
    );
  }

  /**
   * Seconds from acceptance to the command's end, or to now while it is still
   * active, to a tenth of a second. An `unknown` record is measured to its
   * last contact: what happened after it is not known, so it is not counted.
   *
   * @param record - Execution being reported
   * @returns Elapsed seconds, rounded to one decimal place
   */
  private elapsedSeconds(record: ExecutionRecord): number {
    const end =
      record.status === "unknown"
        ? record.lastContactAt
        : (record.exitedAt ??
          (record.status === "starting" || record.status === "running"
            ? Date.now()
            : (record.completedAt ?? Date.now())));
    return Math.round(Math.max(0, end - record.createdAt) / 100) / 10;
  }

  /**
   * How long ago the server last heard from an execution whose outcome is unknown.
   *
   * @param record - Execution being reported
   * @returns `sinceContactSeconds` for an `unknown` record; nothing otherwise
   */
  private contactGap(record: ExecutionRecord): { sinceContactSeconds?: number } {
    return record.status === "unknown" ? { sinceContactSeconds: tenths(Date.now() - record.lastContactAt) } : {};
  }

  /**
   * How long a still-`starting` execution has waited for Archil to confirm it,
   * once that wait is long enough to be worth reporting.
   *
   * @param record - Execution being reported
   * @returns Seconds since acceptance when the status is `starting` and the threshold has passed; otherwise undefined
   */
  private slowStartSeconds(record: ExecutionRecord): number | undefined {
    if (record.status !== "starting") return undefined;
    const elapsedMs = Date.now() - record.createdAt;
    if (elapsedMs < SLOW_START_HINT_MS) return undefined;
    return Math.round(elapsedMs / 100) / 10;
  }

  private cursor(record: ExecutionRecord, position: number, tailShownFrom?: number): string {
    return this.deps.codec.sealCursor(record.cursorHandle, position, tailShownFrom);
  }

  /**
   * Resolve an output cursor to a transcript position, before the calling tool acts.
   *
   * @param record - Execution the cursor must belong to
   * @param cursor - Sealed cursor the caller passed
   * @param tool - Which tool is asking, which decides the recovery for an unusable cursor
   * @returns The position the cursor names, and where a tail preview the caller has seen begins when it carries that mark
   * @throws {DomainError} `CURSOR_INVALID` for a cursor not issued for this execution or beyond the retained output; `CURSOR_EXPIRED` for one before the earliest retained output
   */
  private openCursor(
    record: ExecutionRecord,
    cursor: string,
    tool: keyof typeof CURSOR_INVALID_RECOVERY,
  ): { position: number; tailShownFrom: number | undefined } {
    const payload = this.deps.codec.openCursor(cursor);
    // Another instance's record has no output here, so it has no cursor to resume from.
    const resume =
      record.origin === null
        ? {
            context: { executionId: record.executionId, lastCursor: this.cursor(record, record.transcript.latest) },
            recovery: CURSOR_INVALID_LAST_RECOVERY[tool],
          }
        : { context: { executionId: record.executionId }, recovery: CURSOR_INVALID_RECOVERY[tool] };
    if (payload === undefined || payload.execution !== record.cursorHandle)
      throw new DomainError(
        "CURSOR_INVALID",
        "The cursor was not issued for this execution by this server instance.",
        resume,
      );
    if (payload.position > record.transcript.latest)
      throw new DomainError(
        "CURSOR_INVALID",
        `The cursor is beyond the retained output (latest ${record.transcript.latest} bytes).`,
        resume,
      );
    if (payload.position < record.transcript.earliest)
      throw new DomainError("CURSOR_EXPIRED", "Output before the earliest retained position is no longer available.", {
        context: {
          executionId: record.executionId,
          restartCursor: this.cursor(record, record.transcript.earliest),
          outputLoss: record.transcript.loss,
        },
      });
    return { position: payload.position, tailShownFrom: payload.tailShownFrom };
  }

  private completionConfirmed(record: ExecutionRecord): boolean {
    return (
      (record.status === "exited" || record.status === "failedToStart") &&
      record.transcript.closed &&
      (record.cleanup.status === "confirmed" || record.cleanup.status === "notRequired")
    );
  }

  /**
   * Whether nothing of an execution remains to wait for: its completion is
   * confirmed, or it is a dedicated execution whose outcome stays unknown
   * after its environment was deleted, which ended the command.
   *
   * @param record - Execution to check
   * @returns True when the execution and its cleanup are over
   */
  private over(record: ExecutionRecord): boolean {
    if (this.completionConfirmed(record)) return true;
    return (
      record.route === "dedicated" &&
      record.status === "unknown" &&
      record.environmentDeleted &&
      record.transcript.closed &&
      record.cleanup.status === "confirmed"
    );
  }

  private settled(record: ExecutionRecord): boolean {
    if (record.status === "unknown") return true;
    // completedAt is set when the driver finalizes, after which the record no longer changes.
    return this.completionConfirmed(record) && record.durability.status !== "pending" && record.completedAt !== null;
  }

  /**
   * Whether nothing more will change for an observer without a new request:
   * the execution is settled, or its cleanup has stopped short of confirmation.
   *
   * @param record - Execution being observed
   * @returns True when waiting longer cannot reveal a new state
   */
  private resting(record: ExecutionRecord): boolean {
    if (this.settled(record)) return true;
    const ended = record.status === "exited" || record.status === "failedToStart";
    return ended && (record.cleanup.status === "unverified" || record.cleanup.status === "failed");
  }

  private timeoutReached(record: ExecutionRecord): boolean {
    if (record.stopReason === "timeout") return true;
    // A command that never started has no run for the deadline to end.
    if (record.status === "failedToStart") return false;
    // A lost run is known to have reached its deadline only if the server heard from it that late.
    if (record.status === "unknown") return record.lastContactAt >= record.deadlineAt;
    return Date.now() >= record.deadlineAt && (record.exitedAt === null || record.exitedAt >= record.deadlineAt);
  }

  /**
   * Whole seconds left for the provider's integer timer, rounded up so a
   * positive remainder below one second still launches; zero means expired.
   * The host watchdog still acts at the exact deadline.
   *
   * @param record - Execution whose absolute deadline is measured
   * @returns Whole seconds remaining, or 0 once the deadline has passed
   */
  private remainingSeconds(record: ExecutionRecord): number {
    const remainingMs = record.deadlineAt - Date.now();
    return remainingMs <= 0 ? 0 : Math.ceil(remainingMs / 1000);
  }

  /**
   * Find the execution a caller's reference names, by the rules of
   * {@link resolveHandleReference}: an exact ID, else exactly one execution
   * matching by label or by an ID suffix of at least six characters. Task IDs
   * never come here; they resolve by exact ID through {@link lookup}.
   *
   * @param reference - Full execution ID, exact label, or unique ID suffix
   * @returns The one execution the reference names
   * @throws {DomainError} `EXECUTION_AMBIGUOUS` when several executions match; `STALE_HANDLE` for a full ID carrying another instance's tag that matches nothing; `EXECUTION_NOT_FOUND` otherwise, with near misses as candidates
   */
  private resolveHandle(reference: string): ExecutionRecord {
    let match: HandleMatch<ExecutionRecord>;
    try {
      match = resolveHandleReference(reference, [...this.records.values()], this.syncGhosts(), (record) =>
        this.handleCandidate(record),
      );
    } catch (error) {
      if (error instanceof DomainError && error.code === "EXECUTION_NOT_FOUND") {
        const tag = /^exe-([0-9a-z]+)-[0-9a-f]{16}$/u.exec(reference)?.[1];
        const candidates = error.context.candidates;
        // A near miss, or a tag one character off a known instance's, is a typo: it keeps its candidates.
        if (
          tag !== undefined &&
          tag !== this.instanceTag &&
          (!Array.isArray(candidates) || candidates.length === 0) &&
          !this.mistypedTag(tag)
        )
          throw new DomainError("STALE_HANDLE", `${reference} belongs to a different server instance.`, {
            context: { executionId: reference },
          });
      }
      throw error;
    }
    this.deps.logger.event("execution.handle_resolved", { executionId: match.target.executionId, kind: match.kind });
    return match.target;
  }

  /**
   * Whether an instance tag is one edit away from the tag of this instance or
   * of an instance whose executions this one knows, without being one of them.
   *
   * @param tag - The tag of a full-ID-shaped reference that matched nothing
   * @returns True when the tag reads as a typo of a known tag
   */
  private mistypedTag(tag: string): boolean {
    const known = new Set([this.instanceTag]);
    for (const record of [...this.records.values(), ...this.ghosts.values()]) {
      const recordTag = /^exe-([0-9a-z]+)-/u.exec(record.executionId)?.[1];
      if (recordTag !== undefined) known.add(recordTag);
    }
    return !known.has(tag) && [...known].some((other) => editDistance(tag, other) === 1);
  }

  /**
   * What handle resolution and its error candidates show of an execution.
   *
   * @param record - Execution being described
   * @returns Its ID, label, status, owning instance and whether a registry record of another instance
   */
  private handleCandidate(record: ExecutionRecord): HandleCandidate {
    return {
      executionId: record.executionId,
      label: record.label,
      status: record.status,
      serverInstanceId: record.serverInstanceId,
      origin: record.origin,
    };
  }

  private lookup(executionId: string): ExecutionRecord {
    const record =
      this.records.get(executionId) ?? this.syncGhosts().find((ghost) => ghost.executionId === executionId);
    if (record !== undefined) return record;
    const tag = /^exe-([0-9a-z]+)-/u.exec(executionId)?.[1];
    if (tag !== undefined && tag !== this.instanceTag)
      throw new DomainError("STALE_HANDLE", `${executionId} belongs to a different server instance.`, {
        context: { executionId },
      });
    throw new DomainError("EXECUTION_NOT_FOUND", `${executionId} is not a retained execution of this server.`, {
      context: { executionId },
    });
  }

  // ── persisted registry ───────────────────────────────────────────────────

  /**
   * Write an execution's persisted fields to the registry; the registry skips
   * unchanged records and coalesces writes, so this is called on every change.
   * Another live instance's records are never written.
   *
   * @param record - Execution whose state may have changed
   */
  private persist(record: ExecutionRecord): void {
    const registry = this.deps.registry;
    if (registry === undefined || record.origin === "peer") return;
    registry.upsert({
      executionId: record.executionId,
      serverInstanceId: record.serverInstanceId,
      label: record.label,
      operationId: record.operationId,
      route: record.route,
      status: record.status,
      exitCode: record.exitCode,
      exitReason: record.exitReason === EARLIER_INSTANCE_EXIT_REASON ? EARLIER_INSTANCE_EXIT_REASON : null,
      stopReason: record.stopReason,
      durability: record.durability.status,
      createdAt: record.createdAt,
      startedAt: record.startedAt,
      exitedAt: record.exitedAt,
      completedAt: record.completedAt,
      deadlineAt: record.deadlineAt,
      lastContactAt: record.lastContactAt,
    });
  }

  /**
   * Bring the read-only records of earlier and other live instances up to
   * date with the registry: hydrate new ones, refresh known ones and drop
   * those the registry no longer holds. This instance's own executions are
   * never among them, even once evicted from memory.
   *
   * @returns The records, adopted ones first
   */
  private syncGhosts(): ExecutionRecord[] {
    const registry = this.deps.registry;
    if (registry === undefined) return [];
    const entries = new Map<string, { entry: PersistedExecution; origin: "adopted" | "peer" }>();
    const foreign = (entry: PersistedExecution): boolean =>
      entry.serverInstanceId !== this.deps.instanceId && !this.records.has(entry.executionId);
    // Read first: reading other instances' files adopts any whose instance has exited since.
    const live = registry.liveRecords();
    for (const entry of registry.records())
      if (foreign(entry)) entries.set(entry.executionId, { entry, origin: "adopted" });
    for (const entry of live)
      if (foreign(entry) && !entries.has(entry.executionId)) entries.set(entry.executionId, { entry, origin: "peer" });
    for (const [id, ghost] of this.ghosts)
      if (!entries.has(id)) {
        ghost.transcript.dispose();
        this.ghosts.delete(id);
      }
    const ghosts: ExecutionRecord[] = [];
    for (const { entry, origin } of entries.values()) {
      const known = this.ghosts.get(entry.executionId);
      const ghost = known === undefined ? this.hydrate(entry, origin) : this.refreshGhost(known, entry, origin);
      this.ghosts.set(entry.executionId, ghost);
      ghosts.push(ghost);
    }
    return ghosts;
  }

  /**
   * A read-only execution record built from a persisted one: no output, no
   * command text, no resources, no live connection.
   *
   * @param entry - The persisted record
   * @param origin - Whether this instance adopted it or reads it from a live peer
   * @returns The record
   */
  private hydrate(entry: PersistedExecution, origin: "adopted" | "peer"): ExecutionRecord {
    const transcript = this.deps.spool.create(`registry-${entry.executionId}`, 0);
    transcript.close();
    const record: ExecutionRecord = {
      executionId: entry.executionId,
      serverInstanceId: entry.serverInstanceId,
      origin,
      cursorHandle: this.nextCursorHandle++,
      operationId: entry.operationId,
      operationIdSet: null,
      fingerprint: "",
      route: entry.route,
      label: entry.label,
      commandSummary: "",
      commandSendsSignals: false,
      cwd: "",
      vcpuCount: 0,
      memSizeMib: 0,
      timeoutSeconds: Math.max(0, Math.round((entry.deadlineAt - entry.createdAt) / 1000)),
      createdAt: entry.createdAt,
      startedAt: entry.startedAt,
      exitedAt: entry.exitedAt,
      completedAt: entry.completedAt,
      deadlineAt: entry.deadlineAt,
      status: entry.status,
      stopReason: entry.stopReason,
      exitCode: entry.exitCode,
      exitReason: entry.exitReason,
      startError: null,
      stdinRequested: false,
      terminal: false,
      stdinClosed: true,
      stateVersion: 1,
      transcript,
      cleanup: { status: "notRequired", detail: GHOST_CLEANUP_DETAIL },
      durability: { status: entry.durability, detail: GHOST_DURABILITY_DETAIL },
      slotHeld: false,
      writes: new Map(),
      inputQueue: [],
      pendingInputBytes: 0,
      pumping: false,
      process: null,
      sandbox: null,
      stopRequested: null,
      stopDelivery: null,
      kill: null,
      retirement: null,
      processDone: Promise.resolve(),
      resolveProcessDone: () => undefined,
      head: new Uint8Array(0),
      headState: "output",
      heldOutput: [],
      sentinel: "",
      cleanupSentinel: "",
      checkoutPaths: [],
      checkoutRelative: [],
      checkoutRequested: [],
      delegationIds: [],
      requesterClientId: null,
      hold: null,
      releaseReason: null,
      ledgerFailure: null,
      ledgerRecorded: false,
      providerExitStatus: null,
      checkinFailure: null,
      environmentDeleted: false,
      stopFlushed: null,
      errorTail: new Uint8Array(0),
      watchdog: null,
      waiters: new Set(),
      lastOutputAt: 0,
      lastContactAt: entry.lastContactAt ?? entry.createdAt,
      changedAt: entry.lastContactAt ?? entry.createdAt,
      task: null,
      evidenceProbedAt: 0,
      evidenceProbe: null,
    };
    this.orderOf(record);
    return record;
  }

  /**
   * Take a known read-only record's persisted fields from the registry's latest copy.
   *
   * @param ghost - The record hydrated earlier
   * @param entry - The registry's current copy
   * @param origin - Where the copy came from now
   * @returns The same record, updated
   */
  private refreshGhost(ghost: ExecutionRecord, entry: PersistedExecution, origin: "adopted" | "peer"): ExecutionRecord {
    const before = JSON.stringify([
      ghost.status,
      ghost.exitCode,
      ghost.stopReason,
      ghost.durability.status,
      ghost.completedAt,
    ]);
    ghost.origin = origin;
    ghost.label = entry.label;
    ghost.status = entry.status;
    ghost.exitCode = entry.exitCode;
    ghost.exitReason = entry.exitReason ?? (ghost.status === "exited" ? ghost.exitReason : null);
    ghost.stopReason = entry.stopReason;
    ghost.durability = { status: entry.durability, detail: GHOST_DURABILITY_DETAIL };
    ghost.startedAt = entry.startedAt;
    ghost.exitedAt = entry.exitedAt;
    ghost.completedAt = entry.completedAt;
    ghost.deadlineAt = entry.deadlineAt;
    ghost.lastContactAt = entry.lastContactAt ?? entry.createdAt;
    if (
      JSON.stringify([ghost.status, ghost.exitCode, ghost.stopReason, ghost.durability.status, ghost.completedAt]) !==
      before
    ) {
      ghost.stateVersion++;
      ghost.changedAt = Date.now();
    }
    return ghost;
  }

  /**
   * Answer `tasks/get` for an ID the registry holds but this instance never
   * ran: `working` while another live instance still runs it, otherwise
   * `completed`, its result read as `read_process` reads the record. Only an
   * exact ID is accepted.
   *
   * @param executionId - The task's ID, which is its execution ID
   * @returns The task, or undefined when this instance runs the ID or the registry does not hold it
   */
  persistedTaskView(executionId: string): TaskView | undefined {
    if (this.records.has(executionId)) return undefined;
    const ghost = this.syncGhosts().find((record) => record.executionId === executionId);
    if (ghost === undefined) return undefined;
    const lastUpdatedAt = Math.max(ghost.createdAt, ghost.lastContactAt, ghost.exitedAt ?? 0, ghost.completedAt ?? 0);
    const expiresAt = (ghost.completedAt ?? Date.now()) + this.deps.config.limits.retentionSeconds * 1000;
    const { limits } = this.deps.config;
    return {
      executionId,
      status: ghost.status === "starting" || ghost.status === "running" ? "working" : "completed",
      createdAt: ghost.createdAt,
      lastUpdatedAt,
      ttlMs: Math.max(0, expiresAt - ghost.createdAt),
      page: { maxOutputBytes: limits.outputDefaultBytes, raw: false, verbose: false },
      state: this.compactState(ghost),
    };
  }

  // ── waiting ──────────────────────────────────────────────────────────────

  private touch(record: ExecutionRecord): void {
    record.stateVersion++;
    record.changedAt = Date.now();
    this.persist(record);
    this.settleTask(record);
    this.notify(record);
  }

  private notify(record: ExecutionRecord): void {
    for (const waiter of [...record.waiters]) waiter();
  }

  /**
   * Wait for output past `wakeAt` or a state change, then keep collecting
   * output until it has been quiet for the quiet period, the page is full,
   * the wait ends or the execution comes to rest. One response then carries a
   * whole burst of output instead of its first fragment.
   *
   * @param record - Execution being observed
   * @param start - Transcript position the caller's page starts at
   * @param ms - Longest total wait in milliseconds
   * @param maxBytes - Page size; this much output past `start` ends the wait
   * @param signal - Request abort signal; aborting ends only the wait
   * @param stateChanged - Whether a state change without output should end the wait
   * @param returnOnFirstOutput - Return once new output exists, without collecting more
   * @param wakeAt - Transcript position whose advance ends the wait; defaults to `start`
   */
  private async collect(
    record: ExecutionRecord,
    start: number,
    ms: number,
    maxBytes: number,
    signal: AbortSignal | undefined,
    stateChanged: () => boolean,
    returnOnFirstOutput = false,
    wakeAt = start,
  ): Promise<void> {
    const deadline = Date.now() + ms;
    const transcript = record.transcript;
    await this.waitFor(record, ms, signal, () => transcript.latest > wakeAt || this.resting(record) || stateChanged());
    if (returnOnFirstOutput || transcript.latest <= start) return;
    const full = (): boolean => transcript.latest - start >= maxBytes;
    for (;;) {
      if (this.resting(record) || full() || signal?.aborted === true) return;
      const seen = transcript.latest;
      const until = Math.min(deadline, record.lastOutputAt + this.outputQuietMs);
      if (Date.now() >= until) return;
      await this.waitFor(
        record,
        until - Date.now(),
        signal,
        () => transcript.latest > seen || this.resting(record) || full(),
      );
    }
  }

  /**
   * Whether a state change should end a read's wait before any output arrives.
   *
   * @param record - Execution being observed
   * @param initialVersion - The version when the call began
   * @returns True for a change worth reporting while the command is active
   */
  private stateWake(record: ExecutionRecord, initialVersion: number): boolean {
    // After the command has ended, cleanup and durability move through several
    // internal steps; only the final state, which `resting` detects, is worth a response.
    if (this.ended(record)) return false;
    return record.stateVersion > initialVersion;
  }

  private ended(record: ExecutionRecord): boolean {
    return record.status === "exited" || record.status === "failedToStart" || record.status === "unknown";
  }

  /**
   * A requested wait, capped by the server's `--max-wait-seconds`.
   *
   * @param seconds - The wait the caller asked for
   * @returns The wait that applies
   */
  private cappedWait(seconds: number): number {
    return Math.min(seconds, this.deps.config.maxWaitSeconds);
  }

  /**
   * Wait up to `ms` for `done`, re-checking on every change; request cancellation ends only the wait.
   *
   * @param record - Execution whose change notifications wake the wait
   * @param ms - Longest time to wait in milliseconds
   * @param signal - Request abort signal; aborting stops waiting but never the execution
   * @param done - Predicate evaluated after every change; true ends the wait
   */
  private async waitFor(
    record: ExecutionRecord,
    ms: number,
    signal: AbortSignal | undefined,
    done: () => boolean,
  ): Promise<void> {
    const deadline = Date.now() + ms;
    while (!done() && Date.now() < deadline && signal?.aborted !== true) {
      await new Promise<void>((resolve) => {
        const finish = (): void => {
          clearTimeout(timer);
          record.waiters.delete(finish);
          signal?.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
        record.waiters.add(finish);
        signal?.addEventListener("abort", finish, { once: true });
      });
    }
  }

  // ── retention ────────────────────────────────────────────────────────────

  private safeCompleted(record: ExecutionRecord): boolean {
    return (
      !record.slotHeld && record.completedAt !== null && record.retirement === null && record.inputQueue.length === 0
    );
  }

  /**
   * Count the task bindings not yet released, working or pinned.
   *
   * @returns Bindings that count against the task limit
   */
  private outstandingTasks(): number {
    let count = 0;
    for (const record of this.records.values()) if (record.task !== null && !record.task.released) count++;
    return count;
  }

  /**
   * Count the finished tasks whose records are held past the record limit until their promise.
   *
   * @returns Unreleased bindings with a frozen verdict
   */
  private pinnedTasks(): number {
    let count = 0;
    for (const record of this.records.values())
      if (record.task !== null && !record.task.released && record.task.terminal !== null) count++;
    return count;
  }

  /**
   * Lift a task's pin, so its record is retained like any other again.
   *
   * @param record - Execution whose binding is released
   * @param reason - `delivered` when the finished task was served, `window` when its last promise passed
   */
  private releaseTask(record: ExecutionRecord, reason: "delivered" | "window"): void {
    if (record.task === null || record.task.released) return;
    record.task.released = true;
    this.deps.logger.event("task.released", {
      executionId: record.executionId,
      reason,
      outstanding: this.outstandingTasks(),
      pinned: this.pinnedTasks(),
    });
  }

  /** Release every finished task whose last promised retention has passed. */
  private sweepTaskWindows(): void {
    const now = Date.now();
    for (const record of this.records.values()) {
      const task = record.task;
      if (task !== null && !task.released && task.terminal !== null && now >= task.promisedUntil)
        this.releaseTask(record, "window");
    }
  }

  private expireRecords(): void {
    const cutoff = Date.now() - this.deps.config.limits.retentionSeconds * 1000;
    for (const record of [...this.records.values()])
      if (this.safeCompleted(record) && (record.completedAt ?? Number.POSITIVE_INFINITY) < cutoff) this.evict(record);
  }

  /**
   * Whether a finished task's record is held past the record limit: its
   * result has not been delivered and the last `ttlMs` sent has not passed.
   *
   * @param record - Execution that may be bound to a task
   * @returns True while the record must survive the record limit
   */
  private pinned(record: ExecutionRecord): boolean {
    const task = record.task;
    return task !== null && !task.released && task.terminal !== null && Date.now() < task.promisedUntil;
  }

  private enforceRecordLimit(): void {
    this.sweepTaskWindows();
    const completed = [...this.records.values()]
      .filter((record) => this.safeCompleted(record) && !this.pinned(record))
      .sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0));
    for (const record of completed.slice(0, Math.max(0, completed.length - this.deps.config.limits.completedRecords)))
      this.evict(record);
  }

  private evict(record: ExecutionRecord): void {
    // Only time expiry reaches a record still bound, and that is long after any promise.
    this.releaseTask(record, "window");
    record.transcript.dispose();
    this.records.delete(record.executionId);
    this.providerOffsets.delete(record.executionId);
    if (this.operations.get(record.operationId) === record.executionId) {
      this.operations.delete(record.operationId);
      this.tombstones.add(record.operationId);
      while (this.tombstones.size > OPERATION_TOMBSTONES) {
        const oldest = this.tombstones.values().next().value;
        if (oldest === undefined) break;
        this.tombstones.delete(oldest);
      }
    }
    this.deps.logger.event("execution.evicted", { executionId: record.executionId });
  }

  /**
   * Free the oldest safe completed transcript under global spool pressure.
   *
   * @returns True when a transcript was disposed; false when none was eligible
   */
  private reclaimTranscript(): boolean {
    const candidate = [...this.records.values()]
      .filter((record) => this.safeCompleted(record) && record.transcript.retainedBytes > 0)
      .sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0))[0];
    if (candidate === undefined) return false;
    candidate.transcript.dispose("reclaimed");
    this.touch(candidate);
    return true;
  }

  // ── reconciliation and shutdown ──────────────────────────────────────────

  private async findByLabels(labels: Record<string, string>): Promise<DedicatedSandbox | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const found = await this.deps.dedicated.list(labels);
        if (found[0] !== undefined) return found[0];
        return null;
      } catch (error) {
        this.deps.logger.event("sandbox.lookup_failed", { reason: errorMessage(error) });
        await sleep(1000 * 2 ** attempt);
      }
    }
    return null;
  }

  /**
   * Retry cleanup that could not be confirmed, including ambiguous creations;
   * probe unknown executions for evidence and sweep stale exit-status files.
   */
  private async reconcileUnresolved(): Promise<void> {
    await this.probeAll([...this.records.values()]);
    await this.sweepExitStatus();
    for (const record of [...this.records.values()]) {
      if (record.cleanup.status !== "unverified" && record.cleanup.status !== "failed") continue;
      if (record.retirement !== null) continue;
      // The release monitor owns serverless checkout cleanup, so two retry loops never race on a record.
      if (record.route === "serverless") continue;
      if (record.sandbox === null) {
        const found = await this.findByLabels({
          [OWNER_LABEL]: this.deps.ownership.ownerId,
          [EXECUTION_LABEL]: record.executionId,
        });
        if (found === null) {
          if (Date.now() > record.deadlineAt + SANDBOX_CLEANUP_MARGIN_SECONDS * 1000) {
            // The sandbox TTL has passed: an unseen creation has been deleted by the provider.
            record.cleanup = { status: "confirmed", detail: "No owned environment exists for this execution." };
            this.releaseLedger(record);
            this.finalize(record);
          }
          continue;
        }
        record.sandbox = found;
        this.deps.ownership.recordSandbox(record.executionId, found.id);
      }
      await this.retire(record);
    }
  }

  /**
   * Stop admitting work, retire dedicated executions and wait for serverless ones within the grace.
   *
   * @param graceMs - Time in milliseconds allowed for cleanup before remaining executions are reported unresolved
   * @returns Count of dedicated executions whose sandbox cleanup is not confirmed
   */
  async shutdown(graceMs: number): Promise<{ unresolved: number }> {
    this.admitting = false;
    if (this.reconcileTimer !== null) clearInterval(this.reconcileTimer);
    // Pending checks stay in the ledger; the next start adopts them.
    this.releases?.stop();
    const deadline = Date.now() + graceMs;
    if (this.deps.ready !== undefined) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.deps.ready,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, graceMs);
        }),
      ]);
      clearTimeout(timer);
    }
    const pending: Promise<void>[] = [];
    for (const record of this.records.values()) {
      if (this.over(record)) continue;
      if (record.route === "dedicated") {
        pending.push(
          (async () => {
            if (record.status === "starting" || record.status === "running" || record.status === "unknown")
              await this.stopDedicated(record, "shutdown");
            if (!this.over(record)) await this.retire(record);
          })(),
        );
      } else if (record.status === "starting" || record.status === "running") {
        pending.push(
          (async () => {
            await this.stopServerless(record, "shutdown");
            await this.waitFor(
              record,
              Math.max(0, deadline - Date.now()),
              undefined,
              () => this.completionConfirmed(record) || record.status === "unknown",
            );
          })(),
        );
      }
    }
    await Promise.race([Promise.allSettled(pending), sleep(Math.max(0, deadline - Date.now()))]);
    // Retirements may have settled records from evidence; their files go now rather than wait for a later sweep.
    if (this.exitStatusRemovals.size > 0)
      await Promise.race([Promise.allSettled(this.exitStatusRemovals), sleep(Math.max(0, deadline - Date.now()))]);
    const unresolved = [...this.records.values()].filter((record) => {
      if (record.route === "dedicated") return record.sandbox !== null && record.cleanup.status !== "confirmed";
      return (
        record.checkoutPaths.length > 0 &&
        record.cleanup.status !== "confirmed" &&
        record.cleanup.status !== "notRequired"
      );
    }).length;
    for (const record of this.records.values()) if (record.watchdog !== null) clearTimeout(record.watchdog);
    return { unresolved };
  }
}

/**
 * A holder listing with its entries moved into `more`, the least it can render as.
 *
 * @param holds - The listing to empty
 * @returns The same listing with no entries; an unavailable listing unchanged
 */
function emptiedCheckouts(holds: CheckoutListing): CheckoutListing {
  if (holds.status !== "listed") return holds;
  return { status: "listed", entries: [], more: holds.more + holds.entries.length };
}

/**
 * Startup reconciliation: retire every sandbox and release every checkout the
 * ledger still attributes to this owner.
 *
 * @param entries - Ledger entries left by an earlier run, each with its execution ID and recorded ownership
 * @param ownership - Ledger operations: the owner ID used for label matching, entry removal and failure recording
 * @param dedicated - Backend used to find and delete sandboxes by ID or by ownership labels
 * @param logger - Receives a diagnostic event for each failed reconciliation
 * @param delegations - Host-side delegation backend used for checkout cleanup fallback
 * @returns Counts of entries retired and entries whose cleanup remained unresolved
 */
export async function reconcileLedger(
  entries: readonly {
    executionId: string;
    sandboxId: string | null;
    route?: "serverless" | "dedicated";
    checkoutPaths?: readonly string[];
    delegations?: readonly LedgerDelegation[];
    releaseCheckUntil?: string | null;
  }[],
  ownership: Pick<OwnershipLedger, "ownerId" | "remove" | "recordCleanupFailure">,
  dedicated: DedicatedBackend,
  logger: Logger,
  delegations?: DelegationBackend,
): Promise<{ retired: number; unresolved: number }> {
  let retired = 0;
  let unresolved = 0;
  const now = Date.now();
  for (const entry of entries) {
    // The manager's release monitor keeps checking this entry until its deadline.
    if (monitoredAfterRestart(entry, now)) continue;
    const route = entry.route ?? "dedicated";
    const checkoutPaths = [...(entry.checkoutPaths ?? [])];
    const labels = { [OWNER_LABEL]: ownership.ownerId, [EXECUTION_LABEL]: entry.executionId };
    try {
      if (route === "dedicated") {
        const candidates: DedicatedSandbox[] = [];
        if (entry.sandboxId !== null) {
          const sandbox = await dedicated.get(entry.sandboxId);
          if (sandbox !== null) candidates.push(sandbox);
        } else {
          candidates.push(...(await dedicated.list(labels)));
        }
        for (const sandbox of candidates) {
          const state = await sandbox.refresh();
          if (state.status === "absent" || state.status === "deleted") continue;
          if (state.labels[OWNER_LABEL] !== ownership.ownerId || state.labels[EXECUTION_LABEL] !== entry.executionId) {
            logger.event("reconcile.ownership_mismatch", { executionId: entry.executionId, sandboxId: sandbox.id });
            throw new Error("the recorded sandbox does not carry this owner's labels");
          }
          if (state.status !== "stopped" && state.status !== "exited" && state.status !== "failed")
            await sandbox.stop();
          await sandbox.delete();
          const after = await sandbox.refresh();
          if (after.status !== "absent" && after.status !== "deleted") {
            if (checkoutPaths.length > 0 || after.status !== "deleting")
              throw new Error(`the sandbox is still ${after.status} after deletion`);
          }
          retired++;
        }
      }
      if (checkoutPaths.length > 0) {
        if (delegations === undefined) throw new Error("host delegation cleanup is unavailable");
        const released = await releaseOrphanedDelegations(delegations, {
          route,
          checkoutPaths,
          recordedIds: entry.delegations ?? [],
        });
        if (!released.ok) throw new Error(`checkout delegation cleanup failed: ${released.detail}`);
        if (released.revoked > 0)
          logger.event("reconcile.delegations_released", {
            executionId: entry.executionId,
            route,
            revoked: released.revoked,
          });
      }
      ownership.remove(entry.executionId);
    } catch (error) {
      unresolved++;
      ownership.recordCleanupFailure(entry.executionId, errorMessage(error));
      logger.event("reconcile.failed", { executionId: entry.executionId, reason: errorMessage(error) });
    }
  }
  return { retired, unresolved };
}

/**
 * The start-failure code for a command that never launched because of `reason`.
 *
 * @param reason - Why the execution was stopped before launch
 * @returns DEADLINE_EXCEEDED for a timeout, CANCELLED for any other reason
 */
function unstartedCode(reason: StopReason): "DEADLINE_EXCEEDED" | "CANCELLED" {
  return reason === "timeout" ? "DEADLINE_EXCEEDED" : "CANCELLED";
}

/**
 * True when `labels` carries every expected ownership label with its exact value.
 *
 * @param labels - Labels reported by the provider for a sandbox
 * @param expected - Owner and execution labels required together; extra provider labels are ignored
 * @returns True only when every expected key is present with an equal value
 */
function ownedBy(labels: Readonly<Record<string, string>>, expected: Record<string, string>): boolean {
  return Object.entries(expected).every(([key, value]) => labels[key] === value);
}

function sandboxTtl(remainingSeconds: number): number {
  return Math.min(
    SANDBOX_MAX_TTL_SECONDS,
    Math.max(SANDBOX_MIN_TTL_SECONDS, remainingSeconds + SANDBOX_CLEANUP_MARGIN_SECONDS),
  );
}

function startErrorCode(failure: ProviderError): string {
  if (failure.kind === "unavailable") return "RESOURCE_UNAVAILABLE";
  return "PROVIDER_REJECTED";
}

function serverlessStartErrorCode(record: ExecutionRecord, failure: ProviderError): string {
  if (failure.kind === "conflict") return "DELEGATION_CONFLICT";
  if (failure.kind === "invalid" && record.checkoutPaths.length > 0) return "INVALID_ARGUMENT";
  return startErrorCode(failure);
}

/** Why an execution still holds a concurrency slot. */
type SlotReason = "starting" | "running" | "cleanupPending" | "unknownUntilDeadline" | "unknownUntilDeleted";
const SLOT_REASON_TEXT: Readonly<Record<SlotReason, string>> = {
  starting: "start in progress",
  running: "running",
  cleanupPending: "ended, cleanup not yet confirmed",
  unknownUntilDeadline: `outcome unknown, held until ${UNKNOWN_SLOT_GRACE_MS / 1000} s after its deadline`,
  unknownUntilDeleted: "outcome unknown, held until its environment is deleted",
};

function slotReason(record: ExecutionRecord): SlotReason {
  if (record.status === "starting" || record.status === "running") return record.status;
  if (record.status === "unknown")
    return record.route === "serverless" ? "unknownUntilDeadline" : "unknownUntilDeleted";
  return "cleanupPending";
}

/**
 * Collapse carriage-return redraws in output without a terminal. Programs
 * such as git, curl and package managers redraw a progress line with `\r`
 * even into a pipe, so a single line can carry thousands of intermediate
 * states. Adjacent events of one stream are joined, and each line keeps only
 * the text after its last carriage return inside the line; carriage returns
 * that end a line, as in `\r\n`, are kept. Events without a carriage return
 * pass through unchanged.
 *
 * @param events - One page of output events, in order
 * @returns The events with redraws collapsed; byte counts and cursors still refer to the raw output
 */
export function collapseRedraws(events: readonly OutputEvent[]): OutputEvent[] {
  if (!events.some((event) => event.data.includes("\r"))) return [...events];
  const merged: OutputEvent[] = [];
  for (const event of events) {
    const last = merged.at(-1);
    if (last !== undefined && last.stream === event.stream)
      merged[merged.length - 1] = { ...last, data: last.data + event.data };
    else merged.push({ ...event });
  }
  return merged
    .map((event) => {
      if (!event.data.includes("\r")) return event;
      const data = event.data
        .split("\n")
        .map((line) => {
          const body = line.replace(/\r+$/u, "");
          if (!body.includes("\r")) return line;
          return body.slice(body.lastIndexOf("\r") + 1) + line.slice(body.length);
        })
        .join("\n");
      return { ...event, data };
    })
    .filter((event) => event.data !== "");
}

/**
 * Wait for `promise`, but no longer than `ms`; it keeps running past that.
 *
 * @param promise - Work that never rejects
 * @param ms - Longest wait in milliseconds
 * @returns The promise's value, or undefined when the wait ran out first
 */
async function withinBudget<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Settle with `promise`, or reject once `ms` passes.
 *
 * @param promise - Work to bound
 * @param ms - Longest wait in milliseconds
 * @returns The promise's value
 */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function resolveCwd(cwd: string): string {
  if (cwd.includes("\0")) throw new DomainError("INVALID_ARGUMENT", "cwd must not contain NUL.");
  const absolute = cwd.startsWith("/") ? cwd : `${WORKSPACE_ROOT}/${cwd}`;
  const segments: string[] = [];
  for (const segment of absolute.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

/**
 * The last {@link ERROR_TAIL_BYTES} of `tail` followed by `data`.
 *
 * @param tail - Bytes kept so far
 * @param data - Newly received bytes
 * @returns The end of the combined bytes
 */
function keepTail(tail: Uint8Array, data: Uint8Array): Uint8Array {
  if (data.byteLength >= ERROR_TAIL_BYTES) return data.slice(data.byteLength - ERROR_TAIL_BYTES);
  const kept = tail.subarray(Math.max(0, tail.byteLength + data.byteLength - ERROR_TAIL_BYTES));
  const combined = new Uint8Array(kept.byteLength + data.byteLength);
  combined.set(kept);
  combined.set(data, kept.byteLength);
  return combined;
}

function summarize(command: string): string {
  const firstLine = command.split("\n", 1)[0] ?? "";
  const summary = firstLine.length > 160 ? `${firstLine.slice(0, 160)}…` : firstLine;
  return command.includes("\n") ? `${summary} …` : summary;
}

function fingerprintOf(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * The compact form of a page's events: stream and text only, with adjacent
 * events from the same stream joined into one.
 *
 * @param events - Page events in transcript order
 * @returns One entry per run of output on one stream
 */
/**
 * Milliseconds as seconds to a tenth, as elapsed times are reported.
 *
 * @param ms - A duration in milliseconds; negative counts as zero
 * @returns Seconds rounded to one decimal place
 */
function tenths(ms: number): number {
  return Math.round(Math.max(0, ms) / 100) / 10;
}

function mergeEvents(events: readonly OutputEvent[]): { stream: OutputStream; data: string }[] {
  const merged: { stream: OutputStream; data: string }[] = [];
  for (const event of events) {
    const last = merged.at(-1);
    if (last !== undefined && last.stream === event.stream) last.data += event.data;
    else merged.push({ stream: event.stream, data: event.data });
  }
  return merged;
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The environment a command receives: the configured `env` defaults with the
 * call's own `env` over them, checked against the per-command limits as one set.
 *
 * @param configured - Defaults from the config files' `env`, if any
 * @param own - The call's `env`, already checked on its own
 * @param limits - Entry and byte limits for one command's environment
 * @param limits.envEntries - Most variables one command may carry
 * @param limits.envBytes - Most UTF-8 bytes of names and values one command may carry
 * @returns The merged variables
 * @throws {DomainError} INVALID_ARGUMENT when the merged set exceeds a limit, naming the configured defaults as the cause
 */
function withConfiguredEnv(
  configured: Readonly<Record<string, string>> | undefined,
  own: Readonly<Record<string, string>>,
  limits: { envEntries: number; envBytes: number },
): Readonly<Record<string, string>> {
  if (configured === undefined) return own;
  const merged = { ...configured, ...own };
  const entries = Object.entries(merged);
  const count = Object.keys(configured).length;
  const defaults = `the server's configured env (${count} ${count === 1 ? "variable" : "variables"})`;
  if (entries.length > limits.envEntries)
    throw new DomainError(
      "INVALID_ARGUMENT",
      `env together with ${defaults} has ${entries.length} entries; the limit is ${limits.envEntries}.`,
    );
  const bytes = entries.reduce(
    (total, [name, value]) => total + Buffer.byteLength(name, "utf8") + Buffer.byteLength(value, "utf8"),
    0,
  );
  if (bytes > limits.envBytes)
    throw new DomainError(
      "INVALID_ARGUMENT",
      `env together with ${defaults} holds ${bytes} UTF-8 bytes; the limit is ${limits.envBytes}.`,
    );
  return merged;
}

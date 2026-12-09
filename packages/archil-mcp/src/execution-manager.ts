/**
 * Execution manager.
 *
 * Owns every admitted execution independently of the request that started or
 * observes it. Routing is fixed at admission: a budget of at most 300 seconds
 * without input, terminal or cancellation runs as a streamed serverless
 * execution; anything else gets one fresh dedicated sandbox, retired after the
 * command. Observation never owns execution: cancelling a read or losing a
 * response never stops a command — only `terminate_process`, the deadline
 * watchdog or shutdown does, and only for dedicated executions.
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
  type DedicatedBackend,
  type DedicatedSandbox,
  type LaunchSpec,
  type ProviderError,
  type RemoteExit,
  type RemoteProcess,
  type SandboxSnapshot,
  type ServerlessBackend,
} from "./adapters/types.js";
import {
  type CapabilityState,
  DEFAULT_IMAGE_CAPABILITIES,
  type ImageSelection,
  type Limits,
  type ToolName,
  WORKSPACE_ROOT,
} from "./config.js";
import type { ExecInput, ListInput, ReadInput, TerminateInput, WriteInput } from "./contracts.js";
import { DomainError, errorMessage } from "./errors.js";
import type { Logger } from "./logging.js";
import type { OutputLoss, OutputStream, Transcript, TranscriptSpool } from "./output/transcript.js";
import { buildBootstrap, parseMarker } from "./runtime.js";
import { ContinuationStore, type TokenCodec } from "./tokens.js";

/** Serverless budget ceiling; longer budgets select a dedicated sandbox. */
export const SERVERLESS_MAX_SECONDS = 300;

/** The provider's limit on one submitted command. */
export const PROVIDER_COMMAND_BYTES = 100 * 1024;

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
const WRITE_ACK_WAIT_MS = 5_000;
const REATTACH_ATTEMPTS = 3;
const MARKER_BYTES = 4096;
const HEAD_BYTES = 512;

export type ExecutionStatus = "starting" | "running" | "exited" | "failedToStart" | "unknown";
export type StopReason = "user" | "timeout" | "shutdown" | "interrupted";
type CleanupStatus = "notRequired" | "notRequested" | "inProgress" | "confirmed" | "unverified" | "failed";
type DurabilityStatus = "pending" | "confirmed" | "notApplicable" | "unverified" | "failed";
type DeliveryStatus = "queued" | "handedOff" | "failed" | "indeterminate";

interface WriteRecord {
  writeId: string;
  bytes: Uint8Array;
  closeStdin: boolean;
  fingerprint: string;
  deliveryStatus: DeliveryStatus;
  detail: string;
  settled: boolean;
}

interface ExecutionRecord {
  executionId: string;
  operationId: string;
  fingerprint: string;
  route: "serverless" | "dedicated";
  label: string | null;
  commandSummary: string;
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
  startError: { code: string; message: string } | null;
  stdinRequested: boolean;
  terminal: boolean;
  canCancel: boolean;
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
  retirement: Promise<void> | null;
  processDone: Promise<void>;
  resolveProcessDone: () => void;
  head: Uint8Array;
  /** Whether early output is still held back, is user output, or is a bootstrap failure. */
  headState: "pending" | "output" | "bootstrap";
  heldOutput: { stream: OutputStream; data: Uint8Array }[];
  sentinel: string;
  markerKey: string;
  watchdog: NodeJS.Timeout | null;
  waiters: Set<() => void>;
}

export interface ManagerConfig {
  /** The configured workspace disk, which every sandbox must mount. */
  diskId: string;
  workdir: string;
  toolsDir: string;
  /** Configured PATH entries for commands; undefined keeps the default PATH. */
  path?: readonly string[];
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
  recordIntent(executionId: string, deadlineAt: string): void;
  recordSandbox(executionId: string, sandboxId: string): void;
  recordRetiring(executionId: string): void;
  recordCleanupFailure(executionId: string, reason: string): void;
  remove(executionId: string): void;
}

export interface MarkerStore {
  getBounded(
    key: string,
    maxBytes: number,
  ): Promise<{ kind: "ok"; bytes: Uint8Array } | { kind: "tooLarge" } | { kind: "notFound" }>;
  delete(key: string): Promise<void>;
}

export interface ManagerDependencies {
  config: ManagerConfig;
  serverless: ServerlessBackend;
  dedicated: DedicatedBackend;
  markers: MarkerStore;
  ownership: OwnershipLedger;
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
   * Settles when the ledger left by earlier runs has been reconciled. New
   * executions and shutdown cleanup wait for it; it must never reject.
   */
  ready?: Promise<void>;
}

export const OWNER_LABEL = "goodfoot-archil-mcp-owner";
/** First wait between sandbox state polls; later waits double up to the poll interval. */
export const INITIAL_POLL_MS = 100;
export const EXECUTION_LABEL = "goodfoot-archil-mcp-execution";

export class ExecutionManager {
  private readonly records = new Map<string, ExecutionRecord>();
  private readonly operations = new Map<string, string>();
  private readonly tombstones = new Set<string>();
  private readonly listings: ContinuationStore<number>;
  private readonly capabilities: Record<ToolName, CapabilityState>;
  private readonly instanceTag: string;
  private readonly pollIntervalMs: number;
  private globalPendingInput = 0;
  private admitting = true;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private sequence = 0;

  constructor(private readonly deps: ManagerDependencies) {
    this.instanceTag = deps.instanceId.replace(/^srv-/u, "").slice(0, 12);
    this.listings = new ContinuationStore(deps.codec, deps.config.limits.continuationTokens);
    this.capabilities =
      deps.config.image.kind === "baseImage" && deps.config.image.source === "default"
        ? { ...DEFAULT_IMAGE_CAPABILITIES }
        : { bash: "unverified", npm: "unverified", uv: "unverified", cargo: "unverified" };
    this.pollIntervalMs = deps.pollIntervalMs ?? 1000;
    deps.spool.setReclaimer(() => this.reclaimTranscript());
    this.reconcileTimer = setInterval(() => void this.reconcileUnresolved(), RECONCILE_INTERVAL_MS);
    this.reconcileTimer.unref();
  }

  get instanceId(): string {
    return this.deps.instanceId;
  }

  // ── exec_command ─────────────────────────────────────────────────────────

  async execCommand(input: ExecInput, signal?: AbortSignal): Promise<Record<string, unknown>> {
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
    let envBytes = 0;
    for (const [name, value] of envEntries) {
      if (value.includes("\0")) throw new DomainError("INVALID_ARGUMENT", `env value for ${name} contains NUL.`);
      envBytes += Buffer.byteLength(name, "utf8") + Buffer.byteLength(value, "utf8");
    }
    if (envBytes > limits.envBytes)
      throw new DomainError("INVALID_ARGUMENT", `env exceeds ${limits.envBytes} UTF-8 bytes in total.`);
    const cwd = resolveCwd(input.cwd ?? config.workdir);

    const terminal = input.terminal;
    const stdinRequested = input.stdin || terminal;
    // Size never changes the route: serverless runs the requested shape, and a
    // provider rejection of that shape is reported, never downgraded.
    const route =
      input.timeoutSeconds <= SERVERLESS_MAX_SECONDS && !stdinRequested && !input.cancellable
        ? "serverless"
        : "dedicated";
    const fingerprint = fingerprintOf({
      command: input.command,
      cwd,
      env: Object.fromEntries(envEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      vcpuCount: input.vcpuCount,
      memSizeMib: input.memSizeMib,
      timeoutSeconds: input.timeoutSeconds,
      stdin: stdinRequested,
      terminal,
      cancellable: input.cancellable,
      label: input.label ?? null,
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
            { context: { executionId: existing.executionId, accepted: true } },
          );
        await this.initialObservation(existing, signal);
        return this.view(existing, { replayed: true, maxOutputBytes: input.maxOutputBytes, effectiveWait: 0 });
      }
    }

    const active = [...this.records.values()].filter((record) => record.slotHeld).length;
    if (active >= config.maxConcurrentExecutions)
      throw new DomainError(
        "CAPACITY_EXCEEDED",
        `${active} executions are active or unresolved; the limit is ${config.maxConcurrentExecutions}. No execution was created.`,
      );

    const executionId = `exe-${this.instanceTag}-${randomBytes(8).toString("hex")}`;
    const operationId = input.operationId ?? `op-${randomBytes(8).toString("hex")}`;
    const now = Date.now();
    const bootstrap = buildBootstrap({
      executionId,
      command: input.command,
      cwd,
      envOverrides: input.env,
      stdinOpen: stdinRequested,
      toolsDir: config.toolsDir,
      ...(config.path === undefined ? {} : { path: config.path }),
    });
    const scriptBytes = Buffer.byteLength(bootstrap.script, "utf8");
    if (scriptBytes > PROVIDER_COMMAND_BYTES)
      throw new DomainError(
        "INVALID_ARGUMENT",
        `The wrapped command is ${scriptBytes} bytes, above the provider's ${PROVIDER_COMMAND_BYTES}-byte command limit. No execution was created.`,
        { recovery: "Shorten the command or the working directory, or put long source in a file and run that file." },
      );
    let resolveProcessDone: () => void = () => undefined;
    const processDone = new Promise<void>((resolve) => {
      resolveProcessDone = resolve;
    });
    const record: ExecutionRecord = {
      executionId,
      operationId,
      fingerprint,
      route,
      label: input.label ?? null,
      commandSummary: summarize(input.command),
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
      canCancel: route === "dedicated",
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
      retirement: null,
      processDone,
      resolveProcessDone,
      head: new Uint8Array(0),
      headState: "pending",
      heldOutput: [],
      sentinel: bootstrap.sentinel,
      markerKey: bootstrap.markerKey,
      watchdog: null,
      waiters: new Set(),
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
    });

    const launch: LaunchSpec = {
      script: bootstrap.script,
      env: bootstrap.env,
      vcpuCount: input.vcpuCount,
      memSizeMib: input.memSizeMib,
      timeoutSeconds: input.timeoutSeconds,
      terminal,
      image: config.image,
    };
    const driver = route === "serverless" ? this.runServerless(record, launch) : this.runDedicated(record, launch);
    driver.catch((error: unknown) => this.driverFailed(record, error));
    if (route === "dedicated") {
      record.watchdog = setTimeout(() => this.deadlineReached(record), Math.max(0, record.deadlineAt - Date.now()));
      record.watchdog.unref();
    }

    await this.initialObservation(record, signal);
    return this.view(record, {
      replayed: false,
      maxOutputBytes: input.maxOutputBytes,
      effectiveWait: stdinRequested ? 0 : this.initialWindowSeconds(),
    });
  }

  /**
   * Wait before the next sandbox state poll: short at first, so a quick
   * provider is noticed quickly, then doubling up to the poll interval.
   *
   * @param poll - Zero-based count of polls already made in this wait
   * @returns Milliseconds to wait, between `min(INITIAL_POLL_MS, pollIntervalMs)` and `pollIntervalMs`
   */
  private pollDelay(poll: number): number {
    return Math.min(this.pollIntervalMs, INITIAL_POLL_MS * 2 ** Math.min(poll, 16));
  }

  private initialWindowSeconds(): number {
    return Math.min(this.deps.config.limits.initialObservationSeconds, this.deps.config.maxWaitSeconds);
  }

  private async initialObservation(record: ExecutionRecord, signal: AbortSignal | undefined): Promise<void> {
    if (record.stdinRequested) return;
    const windowMs = Math.min(this.initialWindowSeconds() * 1000, Math.max(0, record.deadlineAt - Date.now()));
    await this.waitFor(record, windowMs, signal, () => this.settled(record));
  }

  // ── serverless driver ────────────────────────────────────────────────────

  private async runServerless(record: ExecutionRecord, launch: LaunchSpec): Promise<void> {
    const remaining = this.remainingSeconds(record);
    if (remaining <= 0) {
      this.failStart(record, "DEADLINE_EXCEEDED", "The execution budget expired before the command could start.");
      record.durability = { status: "notApplicable", detail: "The command never ran." };
      this.finalize(record);
      return;
    }
    let process: RemoteProcess;
    try {
      process = await this.deps.serverless.start({ ...launch, timeoutSeconds: remaining });
    } catch (error) {
      const failure = asProviderError(error);
      if (failure.kind === "transport") {
        this.markUnknown(record, `Starting the execution failed with an unknown outcome: ${failure.message}`);
        record.durability = { status: "unverified", detail: "The execution may have run; its writes are unconfirmed." };
        this.releaseUnknownAtDeadline(record);
        return;
      }
      this.failStart(record, startErrorCode(failure), failure.message);
      record.durability = { status: "notApplicable", detail: "The command never ran." };
      this.finalize(record);
      return;
    }
    record.process = process;
    this.markRunning(record);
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
    this.closeOutput(record);
    record.resolveProcessDone();
    if (exit === null) {
      this.markUnknown(record, "The connection to the execution was lost before its exit was observed.");
      record.stopReason = "interrupted";
      record.durability = { status: "unverified", detail: "The execution's writes could not be confirmed." };
      this.releaseUnknownAtDeadline(record);
      return;
    }
    this.recordExit(record, exit);
    await this.readMarker(record, exit.status === "completed" && record.status === "exited");
    this.finalize(record);
  }

  // ── dedicated driver ─────────────────────────────────────────────────────

  private async runDedicated(record: ExecutionRecord, launch: LaunchSpec): Promise<void> {
    const { ownership, dedicated } = this.deps;
    const remaining = this.remainingSeconds(record);
    ownership.recordIntent(record.executionId, new Date(record.deadlineAt).toISOString());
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
        this.markUnknown(record, `Starting the command had an unknown outcome: ${failure.message}`);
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
        this.deps.logger.event("execution.reattached", { executionId: record.executionId, attempt: attempt + 1 });
      } catch (error) {
        this.deps.logger.event("execution.reattach_failed", {
          executionId: record.executionId,
          reason: errorMessage(error),
        });
      }
    }
    this.closeOutput(record);
    record.resolveProcessDone();
    if (exit !== null) this.recordExit(record, exit);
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
    if (record.status === "running" || record.status === "unknown") {
      // The environment is stopped, so the command is gone; its exit status was not observed.
      record.status = "exited";
      record.exitedAt ??= Date.now();
      record.stopReason ??= record.stopRequested ?? "interrupted";
      record.exitCode = null;
    }
    record.stdinClosed = true;
    this.closeOutput(record);
    record.resolveProcessDone();
    if (record.durability.status === "pending" || record.durability.status === "unverified") {
      const completedNormally =
        record.stopRequested === null && record.status === "exited" && record.stopReason === null;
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
    await this.readMarker(record, false);
    try {
      await sandbox.delete();
      await this.awaitDeletion(sandbox);
      record.cleanup = { status: "confirmed", detail: "The execution environment is stopped and deleted." };
      this.deps.ownership.remove(record.executionId);
    } catch (error) {
      const reason = errorMessage(error);
      this.deps.ownership.recordCleanupFailure(record.executionId, reason);
      record.cleanup = {
        status: "unverified",
        detail: `The environment is stopped; deletion was not confirmed: ${reason}`,
      };
      this.deps.logger.event("sandbox.delete_failed", { executionId: record.executionId, reason });
    }
    this.finalize(record);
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

  private recordExit(record: ExecutionRecord, exit: RemoteExit): void {
    if (record.headState !== "bootstrap") this.releaseHeldOutput(record);
    record.exitedAt = Date.now();
    this.deps.logger.event("execution.exited", {
      executionId: record.executionId,
      status: exit.status,
      elapsedMs: record.exitedAt - record.createdAt,
    });
    record.stdinClosed = true;
    const head = Buffer.from(record.head).toString("utf8");
    if (head.startsWith(record.sentinel)) {
      const message = head.slice(record.sentinel.length).split("\n", 1)[0]?.trim() ?? "";
      record.status = "failedToStart";
      record.startError = { code: "BOOTSTRAP_FAILED", message: message || "The guest bootstrap failed." };
      record.exitCode = null;
      if (/must provide bash, cat and env/u.test(message)) this.capabilities.bash = "unavailable";
      record.durability = { status: "notApplicable", detail: "The command never ran." };
      this.touch(record);
      return;
    }
    record.status = "exited";
    record.exitCode = exit.exitCode;
    record.exitReason = exit.reason;
    if (exit.status === "timed_out") record.stopReason = "timeout";
    else if (exit.status === "cancelled") record.stopReason = record.stopRequested ?? "user";
    if (exit.status !== "completed" && record.durability.status === "pending")
      record.durability = {
        status: "unverified",
        detail: "The command was stopped before completing; not all of its writes may be committed.",
      };
    this.touch(record);
  }

  /**
   * Read and remove the barrier marker; for serverless completions it is the durability evidence.
   *
   * @param record - Execution whose marker object is read; a failed start has none
   * @param establishesDurability - True when a found marker confirms that shared-disk writes are committed
   */
  private async readMarker(record: ExecutionRecord, establishesDurability: boolean): Promise<void> {
    // The guest writes the barrier only after the user's command, which a failed start never reached.
    if (record.status === "failedToStart") return;
    let text: string | null = null;
    try {
      const read = await this.deps.markers.getBounded(record.markerKey, MARKER_BYTES);
      if (read.kind === "ok") text = Buffer.from(read.bytes).toString("utf8");
    } catch (error) {
      this.deps.logger.event("marker.read_failed", { executionId: record.executionId, reason: errorMessage(error) });
    }
    const marker = text === null ? undefined : parseMarker(text);
    if (marker !== undefined) {
      this.capabilities.bash = "available";
      this.capabilities.npm = marker.npm ? "available" : "unavailable";
      this.capabilities.uv = marker.uv ? "available" : "unavailable";
      this.capabilities.cargo = marker.cargo ? "available" : "unavailable";
      try {
        await this.deps.markers.delete(record.markerKey);
      } catch (error) {
        this.deps.logger.event("marker.delete_failed", {
          executionId: record.executionId,
          reason: errorMessage(error),
        });
      }
    }
    if (establishesDurability && record.durability.status === "pending") {
      record.durability =
        marker?.synced === true
          ? { status: "confirmed", detail: "The shared-disk flush barrier written after the command is visible." }
          : marker !== undefined
            ? {
                status: "unverified",
                detail: "The barrier marker is visible but the workspace flush reported failure.",
              }
            : { status: "unverified", detail: "The shared-disk flush barrier was not observed after the command." };
    }
    this.touch(record);
  }

  private markRunning(record: ExecutionRecord): void {
    record.status = "running";
    record.startedAt = Date.now();
    this.deps.logger.event("execution.running", {
      executionId: record.executionId,
      route: record.route,
      elapsedMs: record.startedAt - record.createdAt,
    });
    if (record.route === "dedicated")
      record.cleanup = { status: "notRequested", detail: "The execution environment is active." };
    this.touch(record);
  }

  private markUnknown(record: ExecutionRecord, detail: string): void {
    record.status = "unknown";
    record.exitReason = detail;
    record.stdinClosed = true;
    this.closeOutput(record);
    this.touch(record);
  }

  private failStart(record: ExecutionRecord, code: string, message: string): void {
    record.status = "failedToStart";
    record.startError = { code, message };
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
    if (record.cleanup.status === "inProgress" || record.cleanup.status === "notRequested")
      record.cleanup = { status: record.sandbox === null ? "notRequired" : "unverified", detail: reason };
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
    if (this.completionConfirmed(record) && record.slotHeld) {
      record.slotHeld = false;
      record.completedAt = Date.now();
    }
    this.touch(record);
    this.enforceRecordLimit();
  }

  /**
   * An unknown serverless outcome still ends at the provider's deadline; free the slot then.
   *
   * @param record - Execution whose outcome is unknown; its slot is freed 60 seconds after its deadline
   */
  private releaseUnknownAtDeadline(record: ExecutionRecord): void {
    const timer = setTimeout(
      () => {
        if (record.slotHeld) {
          record.slotHeld = false;
          record.completedAt = Date.now();
          this.touch(record);
        }
      },
      Math.max(0, record.deadlineAt - Date.now()) + 60_000,
    );
    timer.unref();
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
    this.touch(record);
    const process = record.process;
    if (process !== null && (record.status === "running" || record.status === "unknown")) {
      try {
        await process.kill();
      } catch (error) {
        this.deps.logger.event("execution.kill_failed", {
          executionId: record.executionId,
          reason: errorMessage(error),
        });
      }
      await Promise.race([record.processDone, sleep(KILL_SETTLE_MS)]);
      if (record.status === "running") {
        // No exit frame arrived; stopping the environment ends the command.
        await process.disconnect().catch((error: unknown) =>
          this.deps.logger.event("execution.disconnect_failed", {
            executionId: record.executionId,
            reason: errorMessage(error),
          }),
        );
        await this.retire(record);
      }
    }
  }

  // ── input ────────────────────────────────────────────────────────────────

  async writeStdin(input: WriteInput): Promise<Record<string, unknown>> {
    const record = this.lookup(input.executionId);
    const limits = this.deps.config.limits;
    const bytes = Buffer.from(input.data, "utf8");
    if (bytes.byteLength > limits.inputBytes)
      throw new DomainError("INVALID_ARGUMENT", `data exceeds ${limits.inputBytes} UTF-8 bytes.`);
    const fingerprint = fingerprintOf({ data: input.data, closeStdin: input.closeStdin });
    if (input.writeId !== undefined) {
      const existing = record.writes.get(input.writeId);
      if (existing !== undefined) {
        if (existing.fingerprint !== fingerprint)
          throw new DomainError("WRITE_CONFLICT", `writeId ${input.writeId} was used with different input.`, {
            context: { executionId: record.executionId },
          });
        return this.writeView(record, existing, true);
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
        context: { executionId: record.executionId, status: record.status },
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
    return this.writeView(record, write, false);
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

  private writeView(record: ExecutionRecord, write: WriteRecord, replayed: boolean): Record<string, unknown> {
    return {
      resultKind: "input",
      executionId: record.executionId,
      writeId: write.writeId,
      accepted: true,
      replayed,
      bytesAccepted: write.bytes.byteLength,
      closeStdin: write.closeStdin,
      deliveryStatus: write.deliveryStatus,
      detail: write.detail,
    };
  }

  // ── observation ──────────────────────────────────────────────────────────

  async readProcess(input: ReadInput, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const record = this.lookup(input.executionId);
    const start = input.cursor === undefined ? record.transcript.earliest : this.position(record, input.cursor);
    const waitSeconds = Math.min(input.waitSeconds, this.deps.config.maxWaitSeconds);
    const initialVersion = record.stateVersion;
    await this.waitFor(record, waitSeconds * 1000, signal, () => {
      if (record.transcript.latest > start) return true;
      if (input.knownStateVersion !== undefined && record.stateVersion > input.knownStateVersion) return true;
      if (input.knownStateVersion === undefined && record.stateVersion > initialVersion) return true;
      return this.completionConfirmed(record) && record.durability.status !== "pending";
    });
    return this.view(record, {
      position: start,
      maxOutputBytes: input.maxOutputBytes,
      effectiveWait: waitSeconds,
    });
  }

  async terminateProcess(input: TerminateInput, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const record = this.lookup(input.executionId);
    const waitSeconds = Math.min(input.waitSeconds, this.deps.config.maxWaitSeconds);
    const finished = record.status === "exited" || record.status === "failedToStart";
    if (!finished && record.route === "serverless")
      throw new DomainError(
        "CANCELLATION_UNSUPPORTED",
        "This execution cannot be cancelled. It is still running under its existing deadline.",
        {
          context: {
            executionId: record.executionId,
            accepted: true,
            observation: {
              status: record.status,
              canCancel: false,
              timeoutReached: this.timeoutReached(record),
              deadlineAt: new Date(record.deadlineAt).toISOString(),
            },
          },
        },
      );
    if (!finished || (record.route === "dedicated" && record.cleanup.status !== "confirmed")) {
      if (!finished) void this.stopDedicated(record, "user");
      else if (record.cleanup.status === "unverified" || record.cleanup.status === "failed") void this.retire(record);
      await this.waitFor(record, waitSeconds * 1000, signal, () => this.completionConfirmed(record));
    }
    return this.view(record, {
      position: record.transcript.earliest,
      maxOutputBytes: 0,
      effectiveWait: waitSeconds,
    });
  }

  async listProcesses(input: ListInput): Promise<Record<string, unknown>> {
    this.expireRecords();
    const { config } = this.deps;
    let operation: Record<string, unknown> | null = null;
    let executions: Record<string, unknown>[] = [];
    let continuationToken: string | null = null;
    if (input.operationId !== undefined) {
      const executionId = this.operations.get(input.operationId);
      const record = executionId === undefined ? undefined : this.records.get(executionId);
      operation =
        record !== undefined
          ? { operationId: input.operationId, status: "found", execution: this.summary(record) }
          : {
              operationId: input.operationId,
              status: this.tombstones.has(input.operationId) ? "expired" : "notFound",
              execution: null,
            };
    } else {
      const query = JSON.stringify([input.includeCompleted, input.limit]);
      const after =
        input.continuationToken === undefined
          ? -1
          : this.listings.resolve("list_processes", query, input.continuationToken);
      const candidates = [...this.records.values()]
        .filter((record) => input.includeCompleted || !this.completionConfirmed(record) || record.slotHeld)
        .map((record) => ({ record, order: this.orderOf(record) }))
        .filter(({ order }) => order > after)
        .sort((a, b) => a.order - b.order);
      const page = candidates.slice(0, input.limit);
      executions = page.map(({ record }) => this.summary(record));
      const last = page.at(-1);
      if (candidates.length > page.length && last !== undefined)
        continuationToken = this.listings.issue("list_processes", query, last.order);
    }
    return {
      resultKind: "listing",
      serverInstanceId: this.deps.instanceId,
      workspaceRoot: WORKSPACE_ROOT,
      defaults: {
        cwd: config.workdir,
        toolsDir: config.toolsDir,
        vcpuCount: config.vcpuCount,
        memSizeMib: config.memSizeMib,
        timeoutSeconds: config.timeoutSeconds,
        image: config.image.kind === "baseImage" ? { baseImage: config.image.ref } : { imageId: config.image.id },
      },
      capabilities: {
        stdin: true,
        terminal: { supported: true, cols: 80, rows: 24 },
        cancellation: "available when requested, or for executions with input, a terminal or a budget over 300 seconds",
        tools: { ...this.capabilities },
      },
      limits: {
        maxConcurrentExecutions: config.maxConcurrentExecutions,
        activeExecutions: [...this.records.values()].filter((record) => record.slotHeld).length,
        maxWaitSeconds: config.maxWaitSeconds,
        initialObservationSeconds: this.initialWindowSeconds(),
        commandBytes: config.limits.commandBytes,
        envEntries: config.limits.envEntries,
        envBytes: config.limits.envBytes,
        outputMaxBytes: config.limits.outputMaxBytes,
        inputBytes: config.limits.inputBytes,
        fileBytes: config.limits.fileBytes,
        listingResults: config.limits.listingResults,
        globScanEntries: config.limits.globScanEntries,
        completedRecords: config.limits.completedRecords,
        retentionSeconds: config.limits.retentionSeconds,
        transcriptBytesPerExecution: config.limits.transcriptBytesPerExecution,
      },
      executions,
      operation,
      continuationToken,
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

  private view(
    record: ExecutionRecord,
    options: { position?: number; maxOutputBytes: number; effectiveWait: number; replayed?: boolean },
  ): Record<string, unknown> {
    const transcript = record.transcript;
    const position = Math.max(options.position ?? transcript.earliest, transcript.earliest);
    const page =
      options.maxOutputBytes === 0
        ? { events: [], bytes: 0, next: position }
        : transcript.read(position, options.maxOutputBytes, this.deps.config.limits.outputEventsPerPage);
    const completion = this.completionConfirmed(record);
    return {
      ...this.summary(record),
      ...(options.replayed === undefined ? {} : { replayed: options.replayed }),
      output: page.events,
      readFromCursor: this.cursor(record, position),
      nextCursor: this.cursor(record, page.next),
      earliestCursor: this.cursor(record, transcript.earliest),
      latestCursor: this.cursor(record, transcript.latest),
      outputBytes: page.bytes,
      hasMoreOutput: transcript.latest > page.next,
      effectiveWaitSeconds: options.effectiveWait,
      observationComplete: completion && page.next >= transcript.latest,
    };
  }

  private summary(record: ExecutionRecord): Record<string, unknown> {
    const expiresAt =
      record.completedAt === null ? null : record.completedAt + this.deps.config.limits.retentionSeconds * 1000;
    const loss: OutputLoss | null = record.transcript.loss;
    return {
      resultKind: "execution",
      executionId: record.executionId,
      operationId: record.operationId,
      serverInstanceId: this.deps.instanceId,
      accepted: true,
      status: record.status,
      label: record.label,
      commandSummary: record.commandSummary,
      cwd: record.cwd,
      resources: { vcpuCount: record.vcpuCount, memSizeMib: record.memSizeMib },
      createdAt: iso(record.createdAt),
      startedAt: iso(record.startedAt),
      exitedAt: iso(record.exitedAt),
      deadlineAt: iso(record.deadlineAt),
      timeoutSeconds: record.timeoutSeconds,
      timeoutReached: this.timeoutReached(record),
      stopReason: record.stopReason,
      exitCode: record.exitCode,
      signal: null,
      exitReason: record.exitReason,
      startError: record.startError,
      stdinOpen:
        record.stdinRequested && !record.stdinClosed && (record.status === "starting" || record.status === "running"),
      terminal: record.terminal,
      canCancel: record.canCancel,
      stateVersion: record.stateVersion,
      outputClosed: record.transcript.closed,
      outputLoss: loss,
      invalidUtf8Observed: record.transcript.invalidUtf8Observed,
      cleanup: { ...record.cleanup },
      durability: { ...record.durability },
      completionConfirmed: this.completionConfirmed(record),
      retention: {
        targetSeconds: this.deps.config.limits.retentionSeconds,
        expiresAt: iso(expiresAt),
        expired: false,
      },
    };
  }

  private cursor(record: ExecutionRecord, position: number): string {
    return this.deps.codec.seal("cursor", { e: record.executionId, p: position });
  }

  private position(record: ExecutionRecord, cursor: string): number {
    const payload = this.deps.codec.open("cursor", cursor);
    if (payload === undefined || payload.e !== record.executionId || typeof payload.p !== "number")
      throw new DomainError("CURSOR_INVALID", "The cursor was not issued for this execution by this server instance.", {
        context: { executionId: record.executionId, restartCursor: this.cursor(record, record.transcript.earliest) },
      });
    if (payload.p > record.transcript.latest)
      throw new DomainError("CURSOR_INVALID", "The cursor is beyond the retained output.", {
        context: { executionId: record.executionId, restartCursor: this.cursor(record, record.transcript.earliest) },
      });
    if (payload.p < record.transcript.earliest)
      throw new DomainError("CURSOR_EXPIRED", "Output before the earliest retained position is no longer available.", {
        context: {
          executionId: record.executionId,
          restartCursor: this.cursor(record, record.transcript.earliest),
          outputLoss: record.transcript.loss,
        },
      });
    return payload.p;
  }

  private completionConfirmed(record: ExecutionRecord): boolean {
    return (
      (record.status === "exited" || record.status === "failedToStart") &&
      record.transcript.closed &&
      (record.cleanup.status === "confirmed" || record.cleanup.status === "notRequired")
    );
  }

  private settled(record: ExecutionRecord): boolean {
    if (record.status === "unknown") return true;
    return this.completionConfirmed(record) && record.durability.status !== "pending";
  }

  private timeoutReached(record: ExecutionRecord): boolean {
    if (record.stopReason === "timeout") return true;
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

  private lookup(executionId: string): ExecutionRecord {
    const record = this.records.get(executionId);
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

  // ── waiting ──────────────────────────────────────────────────────────────

  private touch(record: ExecutionRecord): void {
    record.stateVersion++;
    this.notify(record);
  }

  private notify(record: ExecutionRecord): void {
    for (const waiter of [...record.waiters]) waiter();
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

  private expireRecords(): void {
    const cutoff = Date.now() - this.deps.config.limits.retentionSeconds * 1000;
    for (const record of [...this.records.values()])
      if (this.safeCompleted(record) && (record.completedAt ?? Number.POSITIVE_INFINITY) < cutoff) this.evict(record);
  }

  private enforceRecordLimit(): void {
    const completed = [...this.records.values()]
      .filter((record) => this.safeCompleted(record))
      .sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0));
    for (const record of completed.slice(0, Math.max(0, completed.length - this.deps.config.limits.completedRecords)))
      this.evict(record);
  }

  private evict(record: ExecutionRecord): void {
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

  /** Retry cleanup that could not be confirmed, including ambiguous creations. */
  private async reconcileUnresolved(): Promise<void> {
    for (const record of [...this.records.values()]) {
      if (record.cleanup.status !== "unverified" && record.cleanup.status !== "failed") continue;
      if (record.retirement !== null) continue;
      if (record.sandbox === null) {
        const found = await this.findByLabels({
          [OWNER_LABEL]: this.deps.ownership.ownerId,
          [EXECUTION_LABEL]: record.executionId,
        });
        if (found === null) {
          if (Date.now() > record.deadlineAt + SANDBOX_CLEANUP_MARGIN_SECONDS * 1000) {
            // The sandbox TTL has passed: an unseen creation has been deleted by the provider.
            record.cleanup = { status: "confirmed", detail: "No owned environment exists for this execution." };
            this.deps.ownership.remove(record.executionId);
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
      if (this.completionConfirmed(record)) continue;
      if (record.route === "dedicated") {
        pending.push(
          (async () => {
            if (record.status === "starting" || record.status === "running" || record.status === "unknown")
              await this.stopDedicated(record, "shutdown");
            if (!this.completionConfirmed(record)) await this.retire(record);
          })(),
        );
      } else {
        pending.push(this.waitFor(record, Math.max(0, deadline - Date.now()), undefined, () => this.settled(record)));
      }
    }
    await Promise.race([Promise.allSettled(pending), sleep(Math.max(0, deadline - Date.now()))]);
    const unresolved = [...this.records.values()].filter(
      (record) => record.route === "dedicated" && record.sandbox !== null && record.cleanup.status !== "confirmed",
    ).length;
    for (const record of this.records.values()) if (record.watchdog !== null) clearTimeout(record.watchdog);
    return { unresolved };
  }
}

/**
 * Startup reconciliation: retire every sandbox the ledger still attributes to this owner.
 *
 * @param entries - Ledger entries left by an earlier run, each with its execution ID and recorded sandbox ID if any
 * @param ownership - Ledger operations: the owner ID used for label matching, entry removal and failure recording
 * @param dedicated - Backend used to find and delete sandboxes by ID or by ownership labels
 * @param logger - Receives a diagnostic event for each failed reconciliation
 * @returns Counts of entries retired and entries whose cleanup remained unresolved
 */
export async function reconcileLedger(
  entries: readonly { executionId: string; sandboxId: string | null }[],
  ownership: Pick<OwnershipLedger, "ownerId" | "remove" | "recordCleanupFailure">,
  dedicated: DedicatedBackend,
  logger: Logger,
): Promise<{ retired: number; unresolved: number }> {
  let retired = 0;
  let unresolved = 0;
  for (const entry of entries) {
    const labels = { [OWNER_LABEL]: ownership.ownerId, [EXECUTION_LABEL]: entry.executionId };
    try {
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
        if (state.status !== "stopped" && state.status !== "exited" && state.status !== "failed") await sandbox.stop();
        await sandbox.delete();
        const after = await sandbox.refresh();
        if (after.status !== "absent" && after.status !== "deleted" && after.status !== "deleting")
          throw new Error(`the sandbox is still ${after.status} after deletion`);
        retired++;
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

function summarize(command: string): string {
  const firstLine = command.split("\n", 1)[0] ?? "";
  const summary = firstLine.length > 160 ? `${firstLine.slice(0, 160)}…` : firstLine;
  return command.includes("\n") ? `${summary} …` : summary;
}

function fingerprintOf(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

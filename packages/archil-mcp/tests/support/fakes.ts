/**
 * In-process provider fakes for the execution manager. They implement the
 * adapter interfaces exactly and fail with `ProviderError`, as the Archil
 * adapters do.
 *
 * @summary Scripted in-process provider fakes and a test harness for the execution manager
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CreateSandboxSpec,
  type DedicatedBackend,
  type DedicatedSandbox,
  type Delegation,
  type DelegationBackend,
  type LaunchSpec,
  ProviderError,
  type RemoteExit,
  type RemoteOutput,
  type RemoteProcess,
  type SandboxSettings,
  type SandboxSnapshot,
  type SandboxStatus,
  type ServerlessBackend,
} from "../../src/adapters/types.js";
import type { ReleaseTiming } from "../../src/checkout-release.js";
import { DEFAULT_LIMITS, type Limits } from "../../src/config.js";
import type { ExecInput } from "../../src/contracts.js";
import { DomainError } from "../../src/errors.js";
import { ExecutionManager, type ManagerConfig, type OwnershipLedger } from "../../src/execution-manager.js";
import { ExecutionRegistry } from "../../src/execution-registry.js";
import type { ExitStatus, ExitStatusStore } from "../../src/exit-status.js";
import type { LogFields, Logger } from "../../src/logging.js";
import { TranscriptSpool } from "../../src/output/transcript.js";
import type { LedgerEntry, LedgerRelease } from "../../src/ownership-store.js";
import { BOOTSTRAP_ENV_NAME } from "../../src/runtime.js";
import { TokenCodec } from "../../src/tokens.js";

const encoder = new TextEncoder();

export const FAKE_DISK_ID = "dsk-test";

/** A remote process whose output, exit and input are scripted by the test. */
export class FakeProcess implements RemoteProcess {
  readonly inputs: string[] = [];
  /** Every input exactly as the provider received it. */
  readonly rawInputs: Uint8Array[] = [];
  stdinClosed = false;
  killed = 0;
  disconnected = 0;
  /** When set, sendInput rejects with this error. */
  inputFailure: ProviderError | null = null;
  /**
   * What kill does; by default the process exits as cancelled.
   *
   * @returns Nothing; replace it to simulate a process that ignores or delays termination
   */
  onKill: () => void = () => this.finish({ status: "cancelled", exitCode: null, reason: "process killed" });

  /**
   * Make kill behave as it does for a streamed serverless exec: the connection
   * closes, so the output iterator and wait() fail and no exit frame follows.
   *
   * @returns This process, for chaining
   */
  killDisconnects(): this {
    this.onKill = () => this.breakStream("Process is disconnected");
    return this;
  }

  private readonly queue: (RemoteOutput | { error: ProviderError })[] = [];
  private ended = false;
  private wake: (() => void) | null = null;
  private exit: RemoteExit | null = null;
  private exitWaiters: ((exit: RemoteExit) => void)[] = [];
  private waitFailure: ProviderError | null = null;
  private offset = 0;

  constructor(readonly id: string = `process_${Math.random().toString(16).slice(2)}`) {}

  /**
   * Emit output at the next provider offset (or an explicit one).
   *
   * @param stream - Output stream the text is attributed to
   * @param text - Text encoded as UTF-8 and queued for the output iterator
   * @param offset - Explicit provider offset across both streams, to simulate gaps or replays; defaults to the end of the previous output
   * @returns This process, for chaining
   */
  emit(stream: "stdout" | "stderr", text: string, offset?: number): this {
    return this.emitBytes(stream, encoder.encode(text), offset);
  }

  /**
   * Emit raw bytes, which may split a UTF-8 character across chunks.
   *
   * @param stream - Output stream the bytes are attributed to
   * @param data - Bytes queued for the output iterator as given
   * @param offset - Explicit provider offset across both streams; defaults to the end of the previous output
   * @returns This process, for chaining
   */
  emitBytes(stream: "stdout" | "stderr", data: Uint8Array, offset?: number): this {
    const at = offset ?? this.offset;
    this.offset = Math.max(this.offset, at + data.byteLength);
    this.queue.push({ stream, offset: at, data });
    this.wake?.();
    return this;
  }

  /**
   * Break the output stream; wait() then rejects too.
   *
   * @param message - Message of the `transport` ProviderError delivered to the output iterator and to wait()
   */
  breakStream(message = "Process connection closed before exit"): void {
    const error = new ProviderError("transport", message);
    this.waitFailure = error;
    this.queue.push({ error });
    this.wake?.();
  }

  finish(exit: RemoteExit): void {
    if (this.exit !== null) return;
    this.exit = exit;
    this.ended = true;
    this.wake?.();
    for (const waiter of this.exitWaiters) waiter(exit);
    this.exitWaiters = [];
  }

  /**
   * Exit shortly, after already queued output has been delivered.
   *
   * @param exit - Exit report delivered to wait() and the output iterator
   * @param ms - Delay in milliseconds before the exit is applied
   * @returns This process, for chaining
   */
  finishLater(exit: RemoteExit, ms = 5): this {
    setTimeout(() => this.finish(exit), ms);
    return this;
  }

  async *output(): AsyncIterable<RemoteOutput> {
    for (;;) {
      const next = this.queue.shift();
      if (next !== undefined) {
        if ("error" in next) throw next.error;
        yield next;
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = null;
    }
  }

  wait(): Promise<RemoteExit> {
    if (this.waitFailure !== null) return Promise.reject(this.waitFailure);
    if (this.exit !== null) return Promise.resolve(this.exit);
    return new Promise((resolve) => this.exitWaiters.push(resolve));
  }

  async sendInput(data: Uint8Array): Promise<void> {
    if (this.inputFailure !== null) throw this.inputFailure;
    this.rawInputs.push(Uint8Array.from(data));
    this.inputs.push(new TextDecoder().decode(data));
  }

  async closeStdin(): Promise<void> {
    this.stdinClosed = true;
  }

  async kill(): Promise<void> {
    this.killed++;
    this.onKill();
  }

  async disconnect(): Promise<void> {
    this.disconnected++;
  }
}

export class FakeServerless implements ServerlessBackend {
  readonly starts: LaunchSpec[] = [];
  /**
   * Decide each start (the launch specification is recorded in `starts`): return a process, now or later, or throw a ProviderError.
   *
   * @returns The process the launch yields; the default prints "ok" and completes with exit code 0
   */
  onStart: (spec: LaunchSpec) => FakeProcess | Promise<FakeProcess> = () =>
    new FakeProcess().emit("stdout", "ok\n").finishLater({ status: "completed", exitCode: 0, reason: null });

  async start(spec: LaunchSpec): Promise<RemoteProcess> {
    this.starts.push(spec);
    return this.onStart(spec);
  }
}

export class FakeSandbox implements DedicatedSandbox {
  status: SandboxStatus = "pending";
  /** Refreshes while pending before the sandbox reports running; -1 stays pending. */
  pendingRefreshes = 1;
  runs: Omit<LaunchSpec, "image" | "vcpuCount" | "memSizeMib">[] = [];
  attaches: { processId: string; offset: number }[] = [];
  stops = 0;
  deletes = 0;
  /** When true, the sandbox remains running after deletion. */
  deleteIneffective = false;
  stopFailure: ProviderError | null = null;
  /** When set, every stop waits for it before the environment reports stopped. */
  stopGate: Promise<void> | null = null;
  onRun: () => FakeProcess = () => new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
  onAttach: (processId: string, offset: number) => FakeProcess = () => {
    throw new ProviderError("transport", "attach unavailable");
  };

  /** What the provider reports; tests may alter it to simulate substitution. */
  settings: SandboxSettings;
  /** Polls that still report `deleting` after a delete request. */
  deletingRefreshes = 0;

  constructor(
    readonly id: string,
    public labels: Record<string, string>,
    spec: { vcpuCount: number; memSizeMib: number } = { vcpuCount: 2, memSizeMib: 4096 },
  ) {
    this.settings = {
      vcpuCount: spec.vcpuCount,
      memSizeMib: spec.memSizeMib,
      idleTtlSeconds: 0,
      onTimeout: "delete",
      mounts: [{ diskId: FAKE_DISK_ID, path: "/mnt/archil", conditional: true, readOnly: false }],
    };
  }

  async refresh(): Promise<SandboxSnapshot> {
    if (this.status === "deleting") {
      if (this.deletingRefreshes > 0) this.deletingRefreshes--;
      else this.status = "absent";
    }
    if (this.status === "pending" && this.pendingRefreshes >= 0) {
      if (this.pendingRefreshes === 0) this.status = "running";
      else this.pendingRefreshes--;
    }
    return this.snapshot();
  }

  async run(spec: Omit<LaunchSpec, "image" | "vcpuCount" | "memSizeMib">): Promise<RemoteProcess> {
    this.runs.push(spec);
    return this.onRun();
  }

  async attach(processId: string, offset: number): Promise<RemoteProcess> {
    this.attaches.push({ processId, offset });
    return this.onAttach(processId, offset);
  }

  async stop(): Promise<SandboxSnapshot> {
    this.stops++;
    if (this.stopGate !== null) await this.stopGate;
    if (this.stopFailure !== null) throw this.stopFailure;
    if (this.status !== "absent") this.status = "stopped";
    return this.snapshot();
  }

  async delete(): Promise<void> {
    this.deletes++;
    if (!this.deleteIneffective) this.status = this.deletingRefreshes > 0 ? "deleting" : "absent";
  }

  private snapshot(): SandboxSnapshot {
    return {
      status: this.status,
      exitReason: null,
      labels: this.status === "absent" ? {} : { ...this.labels },
      settings: this.status === "absent" ? null : { ...this.settings, mounts: [...this.settings.mounts] },
    };
  }
}

export class FakeDedicated implements DedicatedBackend {
  readonly creates: CreateSandboxSpec[] = [];
  readonly sandboxes: FakeSandbox[] = [];
  createFailure: ProviderError | null = null;
  /**
   * Configure each sandbox as it is created, before it is returned to the manager.
   *
   * @returns Nothing; the default leaves the sandbox untouched
   */
  onCreate: (sandbox: FakeSandbox) => void = () => undefined;
  private counter = 0;

  async create(spec: CreateSandboxSpec): Promise<DedicatedSandbox> {
    this.creates.push(spec);
    if (this.createFailure !== null) throw this.createFailure;
    const sandbox = new FakeSandbox(`sbx-${++this.counter}`, { ...spec.labels }, spec);
    this.onCreate(sandbox);
    this.sandboxes.push(sandbox);
    return sandbox;
  }

  async get(id: string): Promise<DedicatedSandbox | null> {
    const sandbox = this.sandboxes.find((candidate) => candidate.id === id);
    return sandbox === undefined || sandbox.status === "absent" ? null : sandbox;
  }

  async list(labels: Record<string, string>): Promise<DedicatedSandbox[]> {
    return this.sandboxes.filter(
      (sandbox) =>
        sandbox.status !== "absent" && Object.entries(labels).every(([key, value]) => sandbox.labels[key] === value),
    );
  }
}

export class FakeDelegations implements DelegationBackend {
  delegations: Delegation[] = [];
  listCalls = 0;
  readonly revokes: { clientId: string; inodeId: number }[] = [];
  listFailure: Error | null = null;
  revokeFailure: Error | null = null;
  /** Whether a successful revoke removes the entry; false simulates a revocation that did not take effect. */
  removeOnRevoke = true;

  async list(): Promise<Delegation[]> {
    this.listCalls++;
    if (this.listFailure !== null) throw this.listFailure;
    return this.delegations.map((delegation) => ({ ...delegation }));
  }

  async revoke(target: { clientId: string; inodeId: number }): Promise<void> {
    this.revokes.push({ ...target });
    if (this.revokeFailure !== null) throw this.revokeFailure;
    if (this.removeOnRevoke)
      this.delegations = this.delegations.filter(
        (delegation) => !(delegation.clientId === target.clientId && delegation.inodeId === target.inodeId),
      );
  }
}

export class MemoryLedger implements OwnershipLedger {
  readonly ownerId = "own-0123456789abcdef01234567";
  readonly entries = new Map<
    string,
    {
      route?: "serverless" | "dedicated";
      sandboxId: string | null;
      checkoutPaths?: string[];
      delegations?: { clientId: string; inodeId: number }[];
      baselineClientIds?: string[];
      status: string;
      failures: string[];
      release?: LedgerRelease;
    }
  >();
  readonly events: string[] = [];

  recordIntent(
    executionId: string,
    _deadlineAt?: string,
    options?: {
      route?: "serverless" | "dedicated";
      checkoutPaths?: readonly string[];
      baselineClientIds?: readonly string[];
    },
  ): void {
    this.entries.set(executionId, {
      route: options?.route ?? "dedicated",
      sandboxId: null,
      checkoutPaths: [...(options?.checkoutPaths ?? [])],
      delegations: [],
      baselineClientIds: [...(options?.baselineClientIds ?? [])],
      status: "intent",
      failures: [],
    });
    this.events.push(`intent:${executionId}`);
  }
  recordDelegations(executionId: string, delegations: readonly { clientId: string; inodeId: number }[]): void {
    const entry = this.entries.get(executionId);
    if (entry !== undefined) entry.delegations = delegations.map((delegation) => ({ ...delegation }));
    this.events.push(`delegations:${executionId}`);
  }
  recordSandbox(executionId: string, sandboxId: string): void {
    const entry = this.entries.get(executionId);
    if (entry !== undefined) Object.assign(entry, { sandboxId, status: "created" });
    this.events.push(`sandbox:${sandboxId}`);
  }
  recordRelease(executionId: string, release: LedgerRelease): void {
    const entry = this.entries.get(executionId);
    if (entry !== undefined) entry.release = { ...release, ownedClientIds: [...release.ownedClientIds] };
    this.events.push(`release:${executionId}:${release.releaseReason}`);
  }
  recordRetiring(executionId: string): void {
    const entry = this.entries.get(executionId);
    if (entry !== undefined) entry.status = "retiring";
    this.events.push(`retiring:${executionId}`);
  }
  recordCleanupFailure(executionId: string, reason: string): void {
    this.entries.get(executionId)?.failures.push(reason);
    this.events.push(`failure:${executionId}`);
  }
  remove(executionId: string): void {
    this.entries.delete(executionId);
    this.events.push(`remove:${executionId}`);
  }
}

/**
 * Exit-status files kept in memory, keyed as the disk keys them: by the
 * instance that started the execution, then its ID. Tests write a file as the
 * guest bootstrap would, and read what the manager read and removed.
 */
export class MemoryExitStatusStore implements ExitStatusStore {
  readonly files = new Map<string, { exitStatus: ExitStatus; modifiedAt: number }>();
  /** Every read, as `<instanceId>/<executionId>`, in order. */
  readonly reads: string[] = [];
  /** Every removal, as `<instanceId>/<executionId>`, in order. */
  readonly removals: string[] = [];
  /** Every sweep's `olderThanMs`, in order. */
  readonly sweeps: number[] = [];
  /** When set, reads reject as an unreachable disk does. */
  readFailure: string | null = null;
  /** When set, every read waits for it after being recorded, as a slow disk does; it answers with what was there when it began. */
  readGate: Promise<void> | null = null;
  /** When set, every removal waits for it after being recorded and before the file goes. */
  removeGate: Promise<void> | null = null;

  /**
   * Leave a file as the bootstrap does after the command ends.
   *
   * @param instanceId - Server instance that started the execution
   * @param executionId - Execution whose status the file holds
   * @param exitStatus - The exit code and end time the file records
   * @param modifiedAt - The object's last-modified time, in epoch milliseconds; defaults to now
   */
  write(instanceId: string, executionId: string, exitStatus: ExitStatus, modifiedAt = Date.now()): void {
    this.files.set(`${instanceId}/${executionId}`, { exitStatus, modifiedAt });
  }

  async read(instanceId: string, executionId: string): Promise<ExitStatus | null> {
    const key = `${instanceId}/${executionId}`;
    this.reads.push(key);
    const file = this.files.get(key);
    if (this.readGate !== null) await this.readGate;
    if (this.readFailure !== null) throw new DomainError("RESOURCE_UNAVAILABLE", this.readFailure);
    return file === undefined ? null : { ...file.exitStatus };
  }

  async remove(instanceId: string, executionId: string): Promise<boolean> {
    const key = `${instanceId}/${executionId}`;
    this.removals.push(key);
    if (this.removeGate !== null) await this.removeGate;
    return this.files.delete(key);
  }

  async sweep(olderThanMs: number): Promise<number> {
    this.sweeps.push(olderThanMs);
    const cutoff = Date.now() - olderThanMs;
    let removed = 0;
    for (const [key, file] of [...this.files])
      if (file.modifiedAt < cutoff) {
        this.files.delete(key);
        removed++;
      }
    return removed;
  }
}

export class SilentLogger implements Logger {
  readonly events: { name: string; fields: LogFields }[] = [];
  event(name: string, fields: LogFields = {}): void {
    this.events.push({ name, fields });
  }
  notice(): void {}
  close(): void {}
}

export interface Harness {
  manager: ExecutionManager;
  serverless: FakeServerless;
  dedicated: FakeDedicated;
  delegations: FakeDelegations;
  ledger: MemoryLedger;
  exitStatus: MemoryExitStatusStore;
  /** The persisted registry, opened over the harness's state directory. */
  registry: ExecutionRegistry;
  /** The state directory the registry lives in. */
  stateDir: string;
  logger: SilentLogger;
  spool: TranscriptSpool;
  instanceId: string;
  dispose(): void;
}

/**
 * Build an execution manager wired to fresh fakes, a temporary spool directory and an in-memory ledger.
 *
 * @param options - Overrides merged over the test defaults
 * @param options.config - Partial manager configuration
 * @param options.limits - Partial limits, merged over the defaults
 * @param options.globalSpoolBytes - Spool byte budget shared by all executions
 * @param options.pollIntervalMs - Ceiling on sandbox poll waits (default 5)
 * @param options.serverlessOverdueMs - Silence allowed past a serverless execution's expected end (default 30 s)
 * @param options.killSettleMs - Time a killed command is given to report its end (default 5 s)
 * @param options.outputQuietMs - Quiet period that ends a read collecting output (default 50 ms, to keep tests fast)
 * @param options.ready - Ledger-reconciliation promise new work waits for
 * @param options.taskPinWindowMs - How long a finished task's record is pinned past each status answer (default 10 minutes)
 * @param options.taskLimit - Most tasks outstanding at once (default 64)
 * @param options.logger - The manager's logger, such as a real `DiagnosticLogger`; `Harness.logger` then records nothing
 * @param options.inheritedReleases - Ledger entries an earlier server left, handed to the release monitor
 * @param options.releaseTiming - Release monitor timing overrides; inline rechecks default to 5 ms apart
 * @param options.stateDir - State directory for the persisted registry; defaults to one inside the harness's temporary directory. Two harnesses over one directory model a restart
 * @param options.instanceId - The server instance ID (default `srv-0123456789abcdef`)
 * @param options.pathExists - Disk existence probe for naming a missing checkout path; absent by default
 * @returns The manager with its fakes, including an in-memory exit-status store; call `dispose` to delete the temporary directory
 */
export function createHarness(
  options: {
    config?: Partial<ManagerConfig>;
    limits?: Partial<Limits>;
    globalSpoolBytes?: number;
    pollIntervalMs?: number;
    serverlessOverdueMs?: number;
    killSettleMs?: number;
    outputQuietMs?: number;
    ready?: Promise<void>;
    taskPinWindowMs?: number;
    taskLimit?: number;
    logger?: Logger;
    inheritedReleases?: readonly LedgerEntry[];
    releaseTiming?: Partial<ReleaseTiming>;
    stateDir?: string;
    instanceId?: string;
    pathExists?: (absolutePath: string) => Promise<boolean | undefined>;
  } = {},
): Harness {
  const directory = mkdtempSync(join(tmpdir(), "archil-mcp-test-"));
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  const spool = new TranscriptSpool(join(directory, "spool"), options.globalSpoolBytes ?? limits.transcriptBytesGlobal);
  const serverless = new FakeServerless();
  const dedicated = new FakeDedicated();
  const delegations = new FakeDelegations();
  const ledger = new MemoryLedger();
  const exitStatus = new MemoryExitStatusStore();
  const logger = new SilentLogger();
  const instanceId = options.instanceId ?? "srv-0123456789abcdef";
  const stateDir = options.stateDir ?? join(directory, "state");
  const registry = ExecutionRegistry.open(
    stateDir,
    instanceId,
    { retentionSeconds: limits.retentionSeconds, completedRecords: limits.completedRecords },
    logger,
  );
  const config: ManagerConfig = {
    diskId: FAKE_DISK_ID,
    workdir: "/mnt/archil",
    toolsDir: "/mnt/archil/.tools",
    image: { kind: "baseImage", ref: "example:latest", source: "cli" },
    vcpuCount: 2,
    memSizeMib: 4096,
    timeoutSeconds: 300,
    maxConcurrentExecutions: 16,
    maxWaitSeconds: 2,
    limits,
    ...options.config,
  };
  const manager = new ExecutionManager({
    config,
    serverless,
    dedicated,
    delegations,
    ownership: ledger,
    exitStatus,
    registry,
    spool,
    codec: new TokenCodec(),
    logger: options.logger ?? logger,
    instanceId,
    pollIntervalMs: options.pollIntervalMs ?? 5,
    ...(options.killSettleMs === undefined ? {} : { killSettleMs: options.killSettleMs }),
    outputQuietMs: options.outputQuietMs ?? 50,
    ...(options.serverlessOverdueMs === undefined ? {} : { serverlessOverdueMs: options.serverlessOverdueMs }),
    ...(options.ready === undefined ? {} : { ready: options.ready }),
    ...(options.taskPinWindowMs === undefined ? {} : { taskPinWindowMs: options.taskPinWindowMs }),
    ...(options.taskLimit === undefined ? {} : { taskLimit: options.taskLimit }),
    ...(options.inheritedReleases === undefined ? {} : { inheritedReleases: options.inheritedReleases }),
    // Inline rechecks 5 ms apart instead of 250 ms keep tests whose holds linger fast.
    releaseTiming: { recheckMs: 5, ...options.releaseTiming },
    ...(options.pathExists === undefined ? {} : { pathExists: options.pathExists }),
  });
  return {
    manager,
    serverless,
    dedicated,
    delegations,
    ledger,
    exitStatus,
    registry,
    stateDir,
    logger,
    spool,
    instanceId,
    dispose: () => {
      registry.release();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

/**
 * Build a valid execution input for tests. Unlike the tool's default it asks
 * for the verbose record, so lifecycle tests can see every field; tests of
 * the compact form pass `verbose: false`.
 *
 * @param overrides - Fields replacing the defaults (`echo hi`, 2 vCPUs, 4096 MiB, 300 s timeout, no stdin, verbose)
 * @returns A complete execution input
 */
export function execInput(overrides: Partial<ExecInput> = {}): ExecInput {
  return {
    command: "echo hi",
    env: {},
    vcpuCount: 2,
    memSizeMib: 4096,
    timeoutSeconds: 300,
    stdin: false,
    terminal: false,
    maxOutputBytes: DEFAULT_LIMITS.outputDefaultBytes,
    raw: false,
    verbose: true,
    ...overrides,
  };
}

/**
 * Poll until `check` holds.
 *
 * @param check - Condition evaluated every 5 ms
 * @param timeoutMs - Maximum wait in milliseconds
 * @throws {Error} When the condition is still false after `timeoutMs`
 */
export async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * The whole guest launch text of a start or run: the fixed launcher stub and
 * the Bash body it evaluates from the launch environment.
 *
 * @param spec - A recorded start or run, or undefined when there was none
 * @param spec.script - The launcher passed as the provider command
 * @param spec.env - The launch environment, holding the body
 * @returns The launcher and the body, joined by a newline; empty without a spec
 */
export function launchText(spec: { script: string; env: Readonly<Record<string, string>> } | undefined): string {
  if (spec === undefined) return "";
  return `${spec.script}\n${spec.env[BOOTSTRAP_ENV_NAME] ?? ""}`;
}

/**
 * Extract the per-execution bootstrap sentinel from a launch script.
 *
 * @param script - Guest bootstrap script passed to the provider
 * @returns The `__ARCHIL_MCP_BOOTSTRAP_<nonce>__` marker
 * @throws {Error} When the script contains no sentinel
 */
export function sentinelOf(script: string): string {
  const match = /__ARCHIL_MCP_BOOTSTRAP_[0-9a-f]+__/u.exec(script);
  if (match === null) throw new Error("no sentinel in script");
  return match[0];
}

/**
 * Concatenate the data of every output event in a tool result.
 *
 * @param result - Structured tool result with an `output` event list
 * @returns The output text in event order
 */
export function outputText(result: Record<string, unknown>): string {
  const output = result.output as { data: string }[];
  return output.map((event) => event.data).join("");
}

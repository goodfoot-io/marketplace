/**
 * The narrow provider surface the execution manager drives. The Archil
 * implementations live in `archil.ts`; tests substitute in-process fakes.
 *
 * @summary Provider-neutral serverless and dedicated-sandbox interfaces with classified errors
 */

import type { ImageSelection } from "../config.js";

export interface RemoteOutput {
  stream: "stdout" | "stderr";
  /** Provider offset across both streams. */
  offset: number;
  data: Uint8Array;
}

export interface RemoteExit {
  status: "completed" | "failed" | "cancelled" | "timed_out";
  exitCode: number | null;
  reason: string | null;
}

/** One started remote process. Its output has exactly one consumer. */
export interface RemoteProcess {
  readonly id: string;
  output(): AsyncIterable<RemoteOutput>;
  wait(): Promise<RemoteExit>;
  /** Resolves once the runtime accepted the bytes. */
  sendInput(data: Uint8Array): Promise<void>;
  closeStdin(): Promise<void>;
  kill(): Promise<void>;
  /** Drop the transport without signalling the process. */
  disconnect(): Promise<void>;
}

export interface LaunchSpec {
  script: string;
  env: Record<string, string>;
  vcpuCount: number;
  memSizeMib: number;
  /** Positive remaining seconds handed to the provider's command timer. */
  timeoutSeconds: number;
  terminal: boolean;
  image: ImageSelection;
  /**
   * Disk-root-relative checkout paths for the serverless workspace mount.
   * Dedicated launches acquire their checkouts through the guest bootstrap.
   */
  checkoutPaths?: readonly string[];
  /** Milliseconds serverless checkout acquisition may queue; defaults to 5000 (`CHECKOUT_QUEUE_MS`). */
  checkoutQueueMs?: number;
}

export interface ServerlessBackend {
  /** Start a streamed execution with the workspace disk at /mnt/archil. */
  start(spec: LaunchSpec): Promise<RemoteProcess>;
}

/** One delegation in Archil's listDelegations response. */
export interface Delegation {
  clientId: string;
  inodeId: number;
  /** Server-resolved path, best-effort; absent when the provider could not resolve it. */
  path?: string;
  isPending: boolean;
  /** True when the client holding it is no longer connected to the disk. */
  isOrphaned: boolean;
}

/** Host-side access to delegation ownership, used only as a cleanup fallback. */
export interface DelegationBackend {
  list(): Promise<Delegation[]>;
  revoke(delegation: { clientId: string; inodeId: number }): Promise<void>;
}

export type SandboxStatus =
  | "pending"
  | "running"
  | "pausing"
  | "paused"
  | "stopping"
  | "stopped"
  | "exited"
  | "failed"
  | "deleting"
  | "deleted"
  | "absent";

/** The provider-reported configuration of a sandbox, checked before launch. */
export interface SandboxSettings {
  vcpuCount: number;
  memSizeMib: number;
  idleTtlSeconds: number;
  onTimeout: string;
  mounts: readonly { diskId: string; path: string; conditional: boolean; readOnly: boolean }[];
}

export interface SandboxSnapshot {
  status: SandboxStatus;
  exitReason: string | null;
  labels: Readonly<Record<string, string>>;
  /** Null once the sandbox is absent. */
  settings: SandboxSettings | null;
}

export interface DedicatedSandbox {
  readonly id: string;
  /** Fresh provider state; `absent` once the sandbox no longer exists. */
  refresh(): Promise<SandboxSnapshot>;
  run(spec: Omit<LaunchSpec, "image" | "vcpuCount" | "memSizeMib">): Promise<RemoteProcess>;
  attach(processId: string, offset: number): Promise<RemoteProcess>;
  /** Request a clean stop and wait while it is stopping. */
  stop(): Promise<SandboxSnapshot>;
  delete(): Promise<void>;
}

export interface CreateSandboxSpec {
  labels: Record<string, string>;
  vcpuCount: number;
  memSizeMib: number;
  image: ImageSelection;
  maxTtlSeconds: number;
}

export interface DedicatedBackend {
  /** Returns as soon as creation is accepted, before the sandbox is running. */
  create(spec: CreateSandboxSpec): Promise<DedicatedSandbox>;
  get(id: string): Promise<DedicatedSandbox | null>;
  /** Sandboxes carrying every given label. */
  list(labels: Record<string, string>): Promise<DedicatedSandbox[]>;
}

/** A provider failure classified for the public error contract. */
export class ProviderError extends Error {
  override readonly name = "ProviderError";
  /**
   * The decimal `ClientIdV1(…)` of the client whose checkout request a
   * conflict error names, which `listDelegations()` reports as `clientId`;
   * undefined when the message names none.
   */
  readonly requesterClientId: string | undefined;

  constructor(
    readonly kind: "rejected" | "unavailable" | "notFound" | "transport" | "conflict" | "invalid",
    message: string,
    readonly status: number | null = null,
    options: { requesterClientId?: string } = {},
  ) {
    super(message);
    this.requesterClientId = options.requesterClientId;
  }
}

/**
 * The requesting client of a queue timeout: `checkout of inode … by client
 * ClientIdV1(<decimal>) timed out`. The same decimal is the `clientId`
 * `listDelegations()` reports; the blocker named later in the message is not it.
 */
const CONFLICT_REQUESTER = /\bby client ClientIdV1\((\d+)\) timed out\b/u;

/**
 * The client whose checkout request a conflict text says timed out in the
 * delegation queue, wherever the text came from: the serverless start error,
 * or the Archil CLI output a dedicated guest's bootstrap passes on.
 *
 * @param message - Archil's conflict text
 * @returns The requester's decimal client ID, or undefined when the text names none
 */
export function conflictRequesterClientId(message: string): string | undefined {
  return CONFLICT_REQUESTER.exec(message)?.[1];
}

/**
 * Any failure as a classified provider error; unclassified failures have unknown effect.
 *
 * @param error - Caught value of any type
 * @returns The same error when already a ProviderError, otherwise a `transport` error carrying the original message
 */
export function asProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  return new ProviderError("transport", error instanceof Error ? error.message : String(error));
}

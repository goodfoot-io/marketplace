/**
 * Archil implementations of the provider surface, over the pinned `disk` SDK.
 *
 * Serverless executions use the SDK's streamed exec with the workspace disk
 * mounted conditionally at the empty key, which the SDK maps to /mnt/archil.
 * Dedicated executions create a labelled sandbox with the same conditional
 * mount, no idle TTL, a bounded maximum TTL and delete-on-timeout.
 *
 * @summary Archil SDK implementations of serverless and dedicated execution with error classification
 */

import { type Archil, ArchilError, type Disk, type Sandbox, type SandboxProcess } from "disk";
import { CHECKOUT_QUEUE_MS } from "../checkout.js";
import type { ImageSelection } from "../config.js";
import { boundErrorDetail } from "../errors.js";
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
  type SandboxSnapshot,
  type SandboxStatus,
  type ServerlessBackend,
} from "./types.js";

const TERMINAL_SIZE = { cols: 80, rows: 24 } as const;
const WORKSPACE_MOUNT = "/mnt/archil";

export class ArchilServerless implements ServerlessBackend {
  constructor(
    private readonly client: Archil,
    private readonly diskId: string,
  ) {}

  async start(spec: LaunchSpec): Promise<RemoteProcess> {
    try {
      const checkout =
        spec.checkoutPaths !== undefined && spec.checkoutPaths.length > 0
          ? { checkoutPaths: [...spec.checkoutPaths], queueMs: spec.checkoutQueueMs ?? CHECKOUT_QUEUE_MS }
          : {};
      const process = await this.client.exec({
        stream: true,
        disks: { "": { disk: this.diskId, conditional: true, ...checkout } },
        command: spec.script,
        env: spec.env,
        vcpuCount: spec.vcpuCount,
        memSizeMib: spec.memSizeMib,
        timeoutSeconds: spec.timeoutSeconds,
        collectOutput: false,
        ...(spec.terminal ? { terminal: { ...TERMINAL_SIZE } } : {}),
        ...imageOptions(spec.image),
      });
      return new SdkProcess(process);
    } catch (error) {
      throw classify(error, { checkout: spec.checkoutPaths !== undefined && spec.checkoutPaths.length > 0 });
    }
  }
}

/** Host-side delegation listing and revocation for cleanup fallback only. */
export class ArchilDelegations implements DelegationBackend {
  private disk: Promise<Disk> | null = null;

  constructor(
    private readonly client: Archil,
    private readonly diskId: string,
  ) {}

  async list(): Promise<Delegation[]> {
    try {
      const delegations = await (await this.diskHandle()).listDelegations();
      return delegations.map((entry) => ({
        clientId: entry.clientId,
        inodeId: entry.inodeId,
        ...(entry.path === undefined ? {} : { path: entry.path }),
        isPending: entry.isPending,
        isOrphaned: entry.isOrphaned,
      }));
    } catch (error) {
      throw classify(error);
    }
  }

  async revoke(delegation: { clientId: string; inodeId: number }): Promise<void> {
    try {
      await (await this.diskHandle()).revokeDelegation({
        clientId: delegation.clientId,
        inodeId: delegation.inodeId,
      });
    } catch (error) {
      throw classify(error);
    }
  }

  private diskHandle(): Promise<Disk> {
    this.disk ??= this.client.disks.get(this.diskId).catch((error: unknown) => {
      this.disk = null;
      throw error;
    });
    return this.disk;
  }
}

export class ArchilDedicated implements DedicatedBackend {
  constructor(
    private readonly client: Archil,
    private readonly diskId: string,
  ) {}

  async create(spec: CreateSandboxSpec): Promise<DedicatedSandbox> {
    try {
      const sandbox = await this.client.sandboxes.create(
        {
          vcpuCount: spec.vcpuCount,
          memSizeMiB: spec.memSizeMib,
          ...imageOptions(spec.image),
          mounts: [{ disk: this.diskId, path: WORKSPACE_MOUNT, conditional: true }],
          idleTtlSeconds: 0,
          maxTtlSeconds: spec.maxTtlSeconds,
          onTimeout: "delete",
          labels: spec.labels,
        },
        { wait: false },
      );
      return new SdkSandbox(sandbox);
    } catch (error) {
      throw classify(error);
    }
  }

  async get(id: string): Promise<DedicatedSandbox | null> {
    try {
      return new SdkSandbox(await this.client.sandboxes.get(id));
    } catch (error) {
      const classified = classify(error);
      if (classified.kind === "notFound") return null;
      throw classified;
    }
  }

  async list(labels: Record<string, string>): Promise<DedicatedSandbox[]> {
    try {
      const sandboxes = await this.client.sandboxes.list({ labels });
      return sandboxes.map((sandbox) => new SdkSandbox(sandbox));
    } catch (error) {
      throw classify(error);
    }
  }
}

const ABSENT: SandboxSnapshot = Object.freeze({ status: "absent", exitReason: null, labels: {}, settings: null });

class SdkSandbox implements DedicatedSandbox {
  constructor(private readonly sandbox: Sandbox) {}

  get id(): string {
    return this.sandbox.id;
  }

  async refresh(): Promise<SandboxSnapshot> {
    try {
      await this.sandbox.refresh();
      return this.snapshot();
    } catch (error) {
      const classified = classify(error);
      if (classified.kind === "notFound") return ABSENT;
      throw classified;
    }
  }

  async run(spec: Omit<LaunchSpec, "image" | "vcpuCount" | "memSizeMib">): Promise<RemoteProcess> {
    try {
      const process = await this.sandbox.run(spec.script, {
        env: spec.env,
        timeoutSeconds: spec.timeoutSeconds,
        collectOutput: false,
        ...(spec.terminal ? { terminal: { ...TERMINAL_SIZE } } : {}),
      });
      return new SdkProcess(process);
    } catch (error) {
      throw classify(error);
    }
  }

  async attach(processId: string, offset: number): Promise<RemoteProcess> {
    try {
      return new SdkProcess(await this.sandbox.attach(processId, { offset, collectOutput: false }));
    } catch (error) {
      throw classify(error);
    }
  }

  async stop(): Promise<SandboxSnapshot> {
    try {
      await this.sandbox.stop();
      return this.snapshot();
    } catch (error) {
      const classified = classify(error);
      if (classified.kind === "notFound") return ABSENT;
      throw classified;
    }
  }

  async delete(): Promise<void> {
    try {
      await this.sandbox.delete();
    } catch (error) {
      const classified = classify(error);
      if (classified.kind !== "notFound") throw classified;
    }
  }

  private snapshot(): SandboxSnapshot {
    const sandbox = this.sandbox;
    return {
      status: sandbox.status as SandboxStatus,
      exitReason: sandbox.exitReason ?? null,
      labels: { ...sandbox.labels },
      settings: {
        vcpuCount: sandbox.vcpuCount,
        memSizeMib: sandbox.memSizeMiB,
        idleTtlSeconds: sandbox.idleTtlSeconds,
        onTimeout: sandbox.onTimeout,
        mounts: sandbox.mounts.map((mount) => ({
          diskId: mount.diskId,
          path: mount.path,
          conditional: mount.conditional,
          readOnly: mount.readOnly,
        })),
      },
    };
  }
}

class SdkProcess implements RemoteProcess {
  constructor(private readonly process: SandboxProcess) {}

  get id(): string {
    return this.process.id;
  }

  async *output(): AsyncIterable<RemoteOutput> {
    try {
      for await (const chunk of this.process.output)
        yield { stream: chunk.stream, offset: chunk.offset, data: chunk.data };
    } catch (error) {
      throw classify(error);
    }
  }

  async wait(): Promise<RemoteExit> {
    try {
      const result = await this.process.wait();
      return { status: result.status, exitCode: result.exitCode ?? null, reason: result.exitReason ?? null };
    } catch (error) {
      throw classify(error);
    }
  }

  async sendInput(data: Uint8Array): Promise<void> {
    try {
      await this.process.sendInput(data);
    } catch (error) {
      throw classify(error);
    }
  }

  async closeStdin(): Promise<void> {
    try {
      await this.process.closeStdin();
    } catch (error) {
      throw classify(error);
    }
  }

  async kill(): Promise<void> {
    try {
      await this.process.kill();
    } catch (error) {
      throw classify(error);
    }
  }

  async disconnect(): Promise<void> {
    try {
      await this.process.disconnect();
    } catch (error) {
      throw classify(error);
    }
  }
}

function imageOptions(image: ImageSelection): { baseImage: string } | { imageId: string } {
  return image.kind === "baseImage" ? { baseImage: image.ref } : { imageId: image.id };
}

/**
 * In-band runtime codes that say the provider is temporarily unable to start a
 * process. The SDK treats the first two as throttled and retries HTTP requests
 * carrying them; `internal_server_error` is the code Archil sent before
 * `started` when it could not reach the execution VM.
 */
const TRANSIENT_RUNTIME_CODES: ReadonlySet<string> = new Set([
  "no_capacity",
  "runtime_retryable",
  "internal_server_error",
  "internal_error",
  "service_unavailable",
  "server_error",
  "bad_gateway",
  "gateway_timeout",
  "overloaded",
  "throttled",
  "too_many_requests",
]);
/** Suffixes that mark a runtime code as a temporary provider condition. */
const TRANSIENT_RUNTIME_SUFFIX = /(_unavailable|_retryable)$/u;
/**
 * Runtime codes that say the provider refused the request before any process
 * started. Only codes named here are definitive rejections; an unknown code
 * may describe a failure after delivery, so it stays an unknown outcome.
 */
const REFUSAL_RUNTIME_CODES: ReadonlySet<string> = new Set([
  "invalid_image",
  "image_not_found",
  "unsupported_image",
  "invalid_size",
  "invalid_vcpu_count",
  "invalid_memory",
  "invalid_mem_size",
  "invalid_resources",
  "quota_exceeded",
  "permission_denied",
  "access_denied",
  "unauthorized",
  "forbidden",
  "invalid_request",
  "invalid_argument",
  "invalid_arguments",
  "session_rejected",
]);
const RUNTIME_ERROR = /^([a-z][a-z0-9_]*): /u;
/**
 * The requesting client of a queue timeout: `checkout of inode … by client
 * ClientIdV1(<decimal>) timed out`. The same decimal is the `clientId`
 * `listDelegations()` reports; the blocker named later in the message is not it.
 */
const CONFLICT_REQUESTER = /\bby client ClientIdV1\((\d+)\) timed out\b/u;

/**
 * Classify an SDK failure. HTTP errors carry a status. An in-band runtime
 * error arrives as `<code>: <message>`; its code decides whether it is a
 * transient provider condition, a known pre-start refusal or an unknown
 * outcome. A connection that closed before confirmation may have delivered the
 * start, so it is a transport failure. Anything unrecognized is transport too.
 *
 * @param error - Value thrown by the SDK or an earlier classification
 * @param options - Launch context; `checkout` marks a serverless start that requested mount checkouts
 * @param options.checkout - Whether the failed start requested mount checkoutPaths
 * @returns A `ProviderError` of kind notFound, unavailable, rejected, conflict, invalid or transport; an existing one is returned as is
 */
export function classify(error: unknown, options: { checkout?: boolean } = {}): ProviderError {
  if (error instanceof ProviderError) return error;
  const message = boundErrorDetail(error instanceof Error ? error.message : String(error));
  if (/delegation checkout timed out|delegation\b.*\bconflict|conflicts with the checkout/iu.test(message)) {
    const requesterClientId = CONFLICT_REQUESTER.exec(message)?.[1];
    return new ProviderError("conflict", message, null, requesterClientId === undefined ? {} : { requesterClientId });
  }
  if (options.checkout === true && /initialization failed/iu.test(message))
    return new ProviderError("invalid", message);
  if (error instanceof ArchilError) {
    const status = error.status;
    if (status === 404) return new ProviderError("notFound", message, status);
    if (status === 429 || status === 503 || status === 507) return new ProviderError("unavailable", message, status);
    if (status >= 400 && status < 500 && status !== 408) return new ProviderError("rejected", message, status);
    return new ProviderError("transport", message, status);
  }
  const runtime = RUNTIME_ERROR.exec(message);
  if (runtime !== null) {
    const code = runtime[1];
    // A dropped connection may have delivered the start frame; the command may have run.
    if (code === "connection_closed") return new ProviderError("transport", message);
    if (
      TRANSIENT_RUNTIME_CODES.has(code) ||
      TRANSIENT_RUNTIME_SUFFIX.test(code) ||
      code === "unavailable" ||
      code === "capacity_exceeded"
    )
      return new ProviderError("unavailable", message);
    if (REFUSAL_RUNTIME_CODES.has(code)) return new ProviderError("rejected", message);
    return new ProviderError("transport", message);
  }
  return new ProviderError("transport", message);
}

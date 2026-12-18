/**
 * Composition root shared by the MCP server and the shell. `openRuntime` does
 * only local work (diagnostic log, state directory, transcript spool), so the
 * server can answer initialize and tools/list at once. Everything that talks
 * to Archil sits behind a preparation gate: loading the `disk` SDK and the
 * execution manager, checking the disk through the control service and the
 * object API at the same time, and reconciling the ownership ledger. Callers
 * start it with `prepare()` as soon as they are connected; every tool call or
 * shell command awaits it through `backend()`, so no work runs unverified.
 *
 * @summary Startup composition root: local prerequisites up front, Archil checks behind a background preparation gate
 */

import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Archil } from "disk";
import type { ArchilConnection, ServerConfig } from "./config.js";
import { DomainError, errorMessage } from "./errors.js";
import type { ExecutionManager } from "./execution-manager.js";
import { ExecutionRegistry } from "./execution-registry.js";
import { ObjectExitStatusStore } from "./exit-status.js";
import type { FileTools } from "./files.js";
import { DiagnosticLogger, type Logger } from "./logging.js";
import { ObjectClient } from "./object-client.js";
import { TranscriptSpool } from "./output/transcript.js";
import { OwnershipStore } from "./ownership-store.js";
import { TokenCodec } from "./tokens.js";

/**
 * A prerequisite failed. Before initialize (log file, state directory, spool) it
 * ends the process with exit 1; an Archil check failure is reported per call.
 */
export class StartupError extends Error {
  override readonly name = "StartupError";

  /**
   * Record a failed prerequisite and whether a retry could succeed.
   *
   * @param message - Sanitized-ready diagnostic
   * @param definitive - True when retrying cannot help (rejected key, unknown disk, denied access)
   */
  constructor(
    message: string,
    readonly definitive = false,
  ) {
    super(message);
  }
}

/** The Archil-backed services that exist once preparation succeeds. */
export interface Backend {
  manager: ExecutionManager;
  files: FileTools;
  /** Object access to the disk, used directly by the shell's tab completion. */
  objects: ObjectClient;
}

/** Everything the MCP server and the shell share. */
export interface Runtime {
  instanceId: string;
  logger: Logger;
  /**
   * Start preparation in the background if it is not already running or
   * done. Failures are logged and reported to the next `backend()` caller.
   */
  prepare(): void;
  /**
   * Await preparation, starting it if needed. Rejects with a `DomainError`:
   * `PROVIDER_REJECTED` for a definitive failure, which is kept and returned
   * to every later caller, or `RESOURCE_UNAVAILABLE` for a transient one,
   * which the next call retries.
   */
  backend(): Promise<Backend>;
  /**
   * Stop admitting work, retire owned environments within `graceMs`, dispose
   * the spool and release this server's ledger. Returns the number of environments
   * whose cleanup could not be confirmed; the ledger keeps them for next start.
   */
  close(graceMs: number): Promise<number>;
}

const DEFINITIVE_RECOVERY =
  "Correct the API key, region or disk ID in the server's configuration, then restart the server. Retrying without a restart returns the same error.";
const TRANSIENT_RECOVERY = "Retry the call; the Archil checks run again.";

/** Internal timing overrides for tests and the live gate; never read from flags, env or config files. */
export interface RuntimeTuning {
  /** Overrides how long a finished task's record is pinned past each status answer, in milliseconds. */
  taskPinWindowMs?: number;
}

/**
 * Acquire the local prerequisites (diagnostic log, state directory, spool) and
 * return the runtime with its preparation gate not yet started. Nothing here
 * contacts Archil. When the state directory or spool fails after the log
 * opened, the reason is also written to the log as `<role>.start_failed`, for
 * clients that do not show the server's stderr.
 *
 * @param config - Resolved server configuration
 * @param role - `server` for the MCP server or `shell` for the interactive shell, which share this startup path
 * @param tuning - Internal timing overrides passed to the execution manager; none outside tests and the live gate
 * @returns The runtime, including a `close` that must be called to release this server's ledger
 * @throws {StartupError} When the log file, state directory or spool cannot be set up
 */
export async function openRuntime(
  config: ServerConfig,
  role: "server" | "shell" = "server",
  tuning: RuntimeTuning = {},
): Promise<Runtime> {
  let logger: DiagnosticLogger;
  try {
    logger = new DiagnosticLogger(config.logFile);
  } catch (error) {
    throw new StartupError(errorMessage(error));
  }
  const instanceId = `srv-${randomBytes(8).toString("hex")}`;
  logger.event(`${role}.starting`, { instanceId, diskId: config.diskId, region: config.region });

  let ownership: OwnershipStore;
  try {
    ownership = OwnershipStore.open(config.stateDir, instanceId, {
      controlBaseUrl: config.controlBaseUrl,
      region: config.region,
      diskId: config.diskId,
    });
  } catch (error) {
    throw failStart(logger, role, error);
  }

  // Never throws: a registry that cannot write logs it and keeps its records in memory.
  const registry = ExecutionRegistry.open(
    config.stateDir,
    instanceId,
    { retentionSeconds: config.limits.retentionSeconds, completedRecords: config.limits.completedRecords },
    logger,
  );

  let spool: TranscriptSpool;
  try {
    const spoolDirectory = mkdtempSync(join(config.spoolDir ?? tmpdir(), "archil-mcp-"));
    spool = new TranscriptSpool(spoolDirectory, config.limits.transcriptBytesGlobal, (error) =>
      logger.event("spool.error", { reason: errorMessage(error) }),
    );
  } catch (error) {
    registry.release();
    ownership.release();
    throw failStart(logger, role, error);
  }
  const codec = new TokenCodec();
  // The ledger as this instance found it: entries from earlier runs, reconciled in the background.
  const inherited = ownership.entries();
  const startedAt = Date.now();

  const build = async (): Promise<Backend> => {
    const [{ Archil }, adapters, executions, { FileTools }] = await Promise.all([
      import("disk"),
      import("./adapters/archil.js"),
      import("./execution-manager.js"),
      import("./files.js"),
    ]);
    const client = new Archil({
      apiKey: config.apiKey,
      region: config.region,
      ...(config.baseUrlOverride === undefined ? {} : { baseUrl: config.baseUrlOverride }),
      s3BaseUrl: config.s3BaseUrl,
    });
    const objects = new ObjectClient({
      baseUrl: config.s3BaseUrl,
      diskId: config.diskId,
      apiKey: config.apiKey,
      ...(config.fileOwner === undefined ? {} : { owner: config.fileOwner }),
      logger,
    });
    const verifying = Date.now();
    await verifyAccess(client, objects, config, adapters.classify);
    logger.event(`${role}.verified`, { elapsedMs: Date.now() - verifying, sinceStartMs: Date.now() - startedAt });

    const dedicated = new adapters.ArchilDedicated(client, config.diskId);
    const delegationBackend = new adapters.ArchilDelegations(client, config.diskId);
    // New work waits for this; file tools do not, since they never touch sandboxes.
    const reconciled = executions
      .reconcileLedger(inherited, ownership, dedicated, logger, delegationBackend)
      .then((outcome) => {
        logger.event(`${role}.reconciled`, { retired: outcome.retired, unresolved: outcome.unresolved });
        if (outcome.unresolved > 0)
          logger.notice(
            `archil-mcp: ${outcome.unresolved} previously owned execution environment(s) could not be retired yet; their records are kept and retried on the next start.`,
          );
      })
      .catch((error: unknown) => logger.event(`${role}.reconcile_failed`, { reason: errorMessage(error) }));
    const manager = new executions.ExecutionManager({
      config,
      serverless: new adapters.ArchilServerless(client, config.diskId),
      dedicated,
      delegations: delegationBackend,
      ownership,
      exitStatus: new ObjectExitStatusStore(objects, config.toolsDir),
      registry,
      spool,
      codec,
      logger,
      instanceId,
      ready: reconciled,
      // Serverless checkouts whose release checking had not ended are monitored again, not tried once.
      inheritedReleases: inherited,
      ...(tuning.taskPinWindowMs === undefined ? {} : { taskPinWindowMs: tuning.taskPinWindowMs }),
      // Called only after a failed start, by which time the file tools below exist.
      pathExists: (absolutePath) => pathExists(files, absolutePath),
    });
    // A write refused by a checkout names its holders in the same terms as a refused command start.
    const files = new FileTools(objects, config.limits, codec, {
      logger,
      describeHolders: (absolutePath) => manager.describeHolders([absolutePath]),
    });
    return { manager, files, objects };
  };

  let preparing: Promise<Backend> | null = null;
  let definitiveFailure: DomainError | null = null;
  let closingStarted = false;

  const backend = (): Promise<Backend> => {
    if (definitiveFailure !== null) return Promise.reject(definitiveFailure);
    if (closingStarted && preparing === null)
      return Promise.reject(new DomainError("RESOURCE_UNAVAILABLE", "The server is shutting down."));
    preparing ??= build().catch((error: unknown) => {
      const failure = error instanceof StartupError ? error : new StartupError(errorMessage(error));
      logger.event(`${role}.verify_failed`, { definitive: failure.definitive, reason: failure.message });
      // The shell prints the failure with the command that hit it; the server has no other place to say it.
      if (role === "server") logger.notice(`archil-mcp: ${failure.message}`);
      const domain = failure.definitive
        ? new DomainError("PROVIDER_REJECTED", failure.message, { recovery: DEFINITIVE_RECOVERY })
        : new DomainError("RESOURCE_UNAVAILABLE", failure.message, { recovery: TRANSIENT_RECOVERY });
      if (failure.definitive) definitiveFailure = domain;
      // A transient failure is forgotten, so the next caller runs the checks again.
      else preparing = null;
      throw domain;
    });
    return preparing;
  };

  const prepare = (): void => {
    backend().catch(() => undefined);
  };

  let closing: Promise<number> | null = null;
  const close = (graceMs: number): Promise<number> => {
    closing ??= (async () => {
      closingStarted = true;
      const deadline = Date.now() + graceMs;
      let unresolved = 0;
      const inFlight = preparing;
      if (inFlight !== null) {
        let timer: NodeJS.Timeout | undefined;
        const ready = await Promise.race([
          inFlight.then(
            (prepared) => prepared,
            () => null,
          ),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
          }),
        ]);
        clearTimeout(timer);
        if (ready !== null) ({ unresolved } = await ready.manager.shutdown(Math.max(0, deadline - Date.now())));
      }
      spool.dispose();
      // After shutdown, so what it stopped is written as stopped by the shutdown; the next instance adopts the file.
      registry.release();
      ownership.release();
      return unresolved;
    })();
    return closing;
  };

  return { instanceId, logger, prepare, backend, close };
}

/**
 * The object-API access `archil-mcp cp` needs: check the key, region and disk
 * through the control service and object access together, and return the client.
 * No state directory is used and no execution environment is involved.
 *
 * @param connection - Key, region, disk and endpoints to verify
 * @returns Object client bound to the disk, ready for streaming transfers
 * @throws {StartupError} When the control service or object API check fails
 */
export async function openObjectAccess(connection: ArchilConnection): Promise<ObjectClient> {
  const [{ Archil }, { classify }] = await Promise.all([import("disk"), import("./adapters/archil.js")]);
  const client = new Archil({
    apiKey: connection.apiKey,
    region: connection.region,
    ...(connection.baseUrlOverride === undefined ? {} : { baseUrl: connection.baseUrlOverride }),
    s3BaseUrl: connection.s3BaseUrl,
  });
  const objects = new ObjectClient({
    baseUrl: connection.s3BaseUrl,
    diskId: connection.diskId,
    apiKey: connection.apiKey,
    ...(connection.fileOwner === undefined ? {} : { owner: connection.fileOwner }),
  });
  await verifyAccess(client, objects, connection, classify);
  return objects;
}

/**
 * Record a failed local startup step in the diagnostics log, close the log and
 * return the error to throw.
 *
 * @param logger - The opened diagnostics log
 * @param role - `server` or `shell`, prefixing the event name
 * @param error - What failed
 * @returns The startup error carrying the failure's message
 */
function failStart(logger: DiagnosticLogger, role: "server" | "shell", error: unknown): StartupError {
  const failure = new StartupError(errorMessage(error));
  logger.event(`${role}.start_failed`, { reason: failure.message });
  logger.close();
  return failure;
}

type Classify = typeof import("./adapters/archil.js")["classify"];

/**
 * Run the control-service and object-API checks at the same time. Both must
 * pass. When both fail, the control failure is reported, since a rejected key
 * or unknown disk explains the object failure too.
 *
 * @param client - Control-service client built from the connection
 * @param objects - Object-API client bound to the disk
 * @param config - Key, region and disk being verified, for the messages
 * @param classify - Provider error classifier from the `disk` adapter
 * @throws {StartupError} The control failure when there is one, otherwise the object failure
 */
async function verifyAccess(
  client: Archil,
  objects: ObjectClient,
  config: ArchilConnection,
  classify: Classify,
): Promise<void> {
  const [control, object] = await Promise.allSettled([
    verifyControl(client, config, classify),
    verifyObjects(objects, config),
  ]);
  if (control.status === "rejected") throw control.reason;
  if (object.status === "rejected") throw object.reason;
}

async function verifyControl(client: Archil, config: ArchilConnection, classify: Classify): Promise<void> {
  try {
    await client.disks.get(config.diskId);
  } catch (error) {
    const failure = classify(error);
    if (failure.status === 401 || failure.status === 403)
      throw new StartupError(
        `the Archil control service rejected the API key in ${config.region}. Check ARCHIL_API_KEY and the region.`,
        true,
      );
    if (failure.kind === "notFound")
      throw new StartupError(
        `disk ${config.diskId} was not found in ${config.region}. Check the disk ID and region.`,
        true,
      );
    throw new StartupError(`the Archil control service could not verify disk ${config.diskId}: ${failure.message}`);
  }
}

async function verifyObjects(objects: ObjectClient, config: ArchilConnection): Promise<void> {
  try {
    await objects.list({ prefix: "", delimiter: true, maxKeys: 1 });
  } catch (error) {
    // Access denied or no such disk will not change on retry; timeouts and outages may.
    const definitive =
      error instanceof DomainError && (error.code === "PROVIDER_REJECTED" || error.code === "NOT_FOUND");
    const detail = error instanceof DomainError && error.code !== "PROVIDER_REJECTED" ? ` (${error.message})` : "";
    throw new StartupError(
      `the Archil object service denied access to ${config.diskId} in ${config.region}. Check the disk ID, region and key permissions.${detail}`,
      definitive,
    );
  }
}

/**
 * Whether a path exists on the disk, by the file tools' `stat_file`, which
 * answers for files and directories alike.
 *
 * @param files - The file tools of this backend
 * @param absolutePath - Path under /mnt/archil
 * @returns True when it exists, false when stat_file reports NOT_FOUND, undefined for any other failure
 */
export async function pathExists(
  files: Pick<FileTools, "statFile">,
  absolutePath: string,
): Promise<boolean | undefined> {
  try {
    await files.statFile({ path: absolutePath });
    return true;
  } catch (error) {
    return error instanceof DomainError && error.code === "NOT_FOUND" ? false : undefined;
  }
}

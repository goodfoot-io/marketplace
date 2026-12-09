/**
 * Composition root: everything that must hold before MCP initialization is
 * acknowledged (configuration.md, Initialization and exit), and the orderly
 * shutdown that retires owned work.
 *
 * @summary Startup composition root that verifies prerequisites and builds the runtime
 */

import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { Archil } from "disk";
import { ArchilDedicated, ArchilServerless, classify } from "./adapters/archil.js";
import type { ArchilConnection, ServerConfig } from "./config.js";
import { DomainError, errorMessage } from "./errors.js";
import { ExecutionManager, reconcileLedger } from "./execution-manager.js";
import { FileTools } from "./files.js";
import { DiagnosticLogger, type Logger } from "./logging.js";
import { ObjectClient } from "./object-client.js";
import { TranscriptSpool } from "./output/transcript.js";
import { OwnershipStore } from "./ownership-store.js";
import { createServer } from "./server.js";
import { TokenCodec } from "./tokens.js";

/** A prerequisite failed: exit 1 with a sanitized diagnostic. */
export class StartupError extends Error {
  override readonly name = "StartupError";
}

export interface RunningServer {
  instanceId: string;
  logger: Logger;
  /** Resolves with the process exit status once shutdown completes. */
  closed: Promise<number>;
  shutdown(reason: string): Promise<number>;
}

/** Everything the MCP server and the shell share once prerequisites hold. */
export interface Runtime {
  instanceId: string;
  logger: Logger;
  manager: ExecutionManager;
  files: FileTools;
  /** Object access to the disk, used directly by the shell's tab completion. */
  objects: ObjectClient;
  /**
   * Stop admitting work, retire owned environments within `graceMs`, dispose
   * the spool and release the state lock. Returns the number of environments
   * whose cleanup could not be confirmed; the ledger keeps them for next start.
   */
  close(graceMs: number): Promise<number>;
}

/**
 * Check every prerequisite in order (logger, state lock, control access,
 * object access, ledger reconciliation, spool) and build the execution
 * manager and file tools. Any failure releases what was acquired and throws
 * `StartupError` with a sanitized-ready message.
 *
 * @param config - Resolved server configuration
 * @param role - `server` for the MCP server or `shell` for the interactive shell, which share this startup path
 * @returns The live runtime, including a `close` that must be called to release the state lock
 * @throws {StartupError} When any prerequisite check fails
 */
export async function openRuntime(config: ServerConfig, role: "server" | "shell" = "server"): Promise<Runtime> {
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
    logger.close();
    throw new StartupError(errorMessage(error));
  }

  try {
    const client = new Archil({
      apiKey: config.apiKey,
      region: config.region,
      ...(config.baseUrlOverride === undefined ? {} : { baseUrl: config.baseUrlOverride }),
      s3BaseUrl: config.s3BaseUrl,
    });
    await verifyControl(client, config);
    const objects = new ObjectClient({ baseUrl: config.s3BaseUrl, diskId: config.diskId, apiKey: config.apiKey });
    await verifyObjects(objects, config);

    const dedicated = new ArchilDedicated(client, config.diskId);
    const reconciled = await reconcileLedger(ownership.entries(), ownership, dedicated, logger);
    logger.event(`${role}.reconciled`, { retired: reconciled.retired, unresolved: reconciled.unresolved });
    if (reconciled.unresolved > 0)
      logger.notice(
        `archil-mcp: ${reconciled.unresolved} previously owned execution environment(s) could not be retired yet; their records are kept and retried on the next start.`,
      );

    const spoolDirectory = mkdtempSync(join(config.spoolDir ?? tmpdir(), "archil-mcp-"));
    const spool = new TranscriptSpool(spoolDirectory, config.limits.transcriptBytesGlobal, (error) =>
      logger.event("spool.error", { reason: errorMessage(error) }),
    );
    const codec = new TokenCodec();
    const manager = new ExecutionManager({
      config,
      serverless: new ArchilServerless(client, config.diskId),
      dedicated,
      markers: objects,
      ownership,
      spool,
      codec,
      logger,
      instanceId,
    });
    const files = new FileTools(objects, config.limits, codec);
    let closing: Promise<number> | null = null;
    const close = (graceMs: number): Promise<number> => {
      closing ??= (async () => {
        const { unresolved } = await manager.shutdown(graceMs);
        spool.dispose();
        ownership.release();
        return unresolved;
      })();
      return closing;
    };
    return { instanceId, logger, manager, files, objects, close };
  } catch (error) {
    ownership.release();
    logger.close();
    if (error instanceof StartupError) throw error;
    throw new StartupError(errorMessage(error));
  }
}

/**
 * The object-API access `archil-mcp cp` needs: check the key, region and disk
 * through the control service, then object access, and return the client.
 * Nothing local is locked and no execution environment is involved.
 *
 * @param connection - Key, region, disk and endpoints to verify
 * @returns Object client bound to the disk, ready for streaming transfers
 * @throws {StartupError} When the control service or object API check fails
 */
export async function openObjectAccess(connection: ArchilConnection): Promise<ObjectClient> {
  const client = new Archil({
    apiKey: connection.apiKey,
    region: connection.region,
    ...(connection.baseUrlOverride === undefined ? {} : { baseUrl: connection.baseUrlOverride }),
    s3BaseUrl: connection.s3BaseUrl,
  });
  await verifyControl(client, connection);
  const objects = new ObjectClient({
    baseUrl: connection.s3BaseUrl,
    diskId: connection.diskId,
    apiKey: connection.apiKey,
  });
  await verifyObjects(objects, connection);
  return objects;
}

/**
 * Open the runtime, attach the MCP server to a stdio transport and wire
 * orderly shutdown.
 *
 * @param config - Resolved server configuration
 * @param io - Transport streams; defaults to the process stdio
 * @param io.stdin - Stream carrying incoming MCP messages
 * @param io.stdout - Stream receiving outgoing MCP messages
 * @returns Handle for waiting on and closing the running server
 * @throws {StartupError} When a prerequisite check fails before the transport connects
 */
export async function startServer(
  config: ServerConfig,
  io: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream } = {
    stdin: process.stdin,
    stdout: process.stdout,
  },
): Promise<RunningServer> {
  const runtime = await openRuntime(config, "server");
  const { instanceId, logger, manager, files } = runtime;
  try {
    const server = createServer({
      manager,
      files,
      defaults: { vcpuCount: config.vcpuCount, memSizeMib: config.memSizeMib, timeoutSeconds: config.timeoutSeconds },
      outgoingMessageBytes: config.limits.outgoingMessageBytes,
      logger,
    });

    let resolveClosed: (code: number) => void = () => undefined;
    const closed = new Promise<number>((resolve) => {
      resolveClosed = resolve;
    });
    let shuttingDown: Promise<number> | null = null;
    const shutdown = (reason: string): Promise<number> => {
      shuttingDown ??= (async () => {
        logger.event("server.shutdown", { reason });
        const unresolved = await runtime.close(config.limits.shutdownGraceSeconds * 1000);
        await server
          .close()
          .catch((error: unknown) => logger.event("server.close_failed", { reason: errorMessage(error) }));
        if (unresolved > 0)
          logger.notice(
            `archil-mcp: cleanup is unconfirmed after ${config.limits.shutdownGraceSeconds} seconds. The ownership ledger was preserved for reconciliation.`,
          );
        logger.event("server.stopped", { unresolved });
        logger.close();
        const code = unresolved > 0 ? 1 : 0;
        resolveClosed(code);
        return code;
      })();
      return shuttingDown;
    };

    const transport = new StdioServerTransport(io.stdin as NodeJS.ReadStream, io.stdout as NodeJS.WriteStream, {
      maxBufferSize: config.limits.incomingMessageBytes,
    });
    transport.onclose = () => void shutdown("stdin closed");
    await server.connect(transport);
    logger.event("server.ready", { instanceId });
    return { instanceId, logger, closed, shutdown };
  } catch (error) {
    await runtime.close(0);
    logger.close();
    if (error instanceof StartupError) throw error;
    throw new StartupError(errorMessage(error));
  }
}

async function verifyControl(client: Archil, config: ArchilConnection): Promise<void> {
  try {
    await client.disks.get(config.diskId);
  } catch (error) {
    const failure = classify(error);
    if (failure.status === 401 || failure.status === 403)
      throw new StartupError(
        `the Archil control service rejected the API key in ${config.region}. Check ARCHIL_API_KEY and the region.`,
      );
    if (failure.kind === "notFound")
      throw new StartupError(`disk ${config.diskId} was not found in ${config.region}. Check the disk ID and region.`);
    throw new StartupError(`the Archil control service could not verify disk ${config.diskId}: ${failure.message}`);
  }
}

async function verifyObjects(objects: ObjectClient, config: ArchilConnection): Promise<void> {
  try {
    await objects.list({ prefix: "", delimiter: true, maxKeys: 1 });
  } catch (error) {
    const detail = error instanceof DomainError && error.code !== "PROVIDER_REJECTED" ? ` (${error.message})` : "";
    throw new StartupError(
      `the Archil object service denied access to ${config.diskId} in ${config.region}. Check the disk ID, region and key permissions.${detail}`,
    );
  }
}

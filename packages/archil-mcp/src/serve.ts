/**
 * The MCP server process: open the shared runtime (startup.ts), load the
 * bundled skill (skills.ts), attach the MCP server to a stdio transport and
 * wire orderly shutdown. Kept apart from
 * startup.ts so the shell and `cp` never load the MCP server SDK.
 *
 * @summary Start the stdio MCP server on top of the shared runtime and handle its shutdown
 */

import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import type { ServerConfig } from "./config.js";
import { errorMessage } from "./errors.js";
import type { Logger } from "./logging.js";
import { createServer } from "./server.js";
import { bundledSkillsRoot, loadBundledSkills } from "./skills.js";
import { openRuntime, StartupError } from "./startup.js";

export interface RunningServer {
  instanceId: string;
  logger: Logger;
  /** Resolves with the process exit status once shutdown completes. */
  closed: Promise<number>;
  shutdown(reason: string): Promise<number>;
}

/**
 * Open the runtime, load and attach the bundled skill, attach the MCP server
 * to a stdio transport and wire orderly shutdown.
 *
 * @param config - Resolved server configuration
 * @param io - Transport streams; defaults to the process stdio
 * @param io.stdin - Stream carrying incoming MCP messages
 * @param io.stdout - Stream receiving outgoing MCP messages
 * @param skillsRoot - Folder of bundled skills; the package's own, except in tests of a broken bundle
 * @returns Handle for waiting on and closing the running server
 * @throws {StartupError} When a prerequisite check fails or the bundled skill is missing or invalid, before the transport connects
 */
export async function startServer(
  config: ServerConfig,
  io: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream } = {
    stdin: process.stdin,
    stdout: process.stdout,
  },
  skillsRoot: string = bundledSkillsRoot(),
): Promise<RunningServer> {
  const runtime = await openRuntime(config, "server");
  const { instanceId, logger } = runtime;
  try {
    // Loads from the package's own files, never from Archil; a broken bundle fails startup instead of serving no skill.
    const skills = await loadBundledSkills(logger, skillsRoot);
    const server = createServer({
      backend: runtime.backend,
      defaults: { vcpuCount: config.vcpuCount, memSizeMib: config.memSizeMib, timeoutSeconds: config.timeoutSeconds },
      ...(config.instructions === undefined ? {} : { instructions: config.instructions }),
      outgoingMessageBytes: config.limits.outgoingMessageBytes,
      resultBytes: config.limits.resultBytes,
      logger,
    });
    skills.attach(server);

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
    // Load the Archil modules, check access and reconcile the ledger now, while the client is still
    // initializing. One turn of the event loop first lets an initialize request already on stdin be
    // answered before module loading occupies the thread.
    setImmediate(() => runtime.prepare());
    return { instanceId, logger, closed, shutdown };
  } catch (error) {
    // Recorded like openRuntime's own failures, for clients that do not show the server's stderr.
    const failure = error instanceof StartupError ? error : new StartupError(errorMessage(error));
    logger.event("server.start_failed", { reason: failure.message });
    await runtime.close(0);
    logger.close();
    throw failure;
  }
}

/**
 * The MCP server process: open the shared runtime (startup.ts), load the
 * bundled skill (skills.ts), serve both protocol eras over stdio through the
 * SDK's `serveStdio` and wire orderly shutdown. Kept apart from startup.ts so
 * the shell and `cp` never load the MCP server SDK.
 *
 * `serveStdio` owns the era decision: a 2026-07-28 client opens with
 * `server/discover`, a 2025-era client with `initialize`, and the factory
 * builds one instance for the era chosen. A `server/discover` probe instance
 * is discarded when the client falls back to `initialize`, so shutdown hangs
 * off the transport, never off an instance.
 *
 * @summary Serve the stdio MCP server for both protocol eras on top of the shared runtime and handle its shutdown
 */

import type { Readable, Writable } from "node:stream";
import type { McpServer, Transport } from "@modelcontextprotocol/server";
import { type StdioServerHandle, StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import type { ServerConfig } from "./config.js";
import { contractVersion } from "./contract-version.js";
import { errorMessage } from "./errors.js";
import { overBudgetNotice, SERVER_INSTRUCTIONS } from "./instructions.js";
import type { Logger } from "./logging.js";
import { createServer, type ServerDependencies, type ServerEra } from "./server.js";
import { bundledSkillsRoot, loadBundledSkills } from "./skills.js";
import { openRuntime, type RuntimeTuning, StartupError } from "./startup.js";

export interface RunningServer {
  instanceId: string;
  logger: Logger;
  /** Resolves with the process exit status once shutdown completes. */
  closed: Promise<number>;
  shutdown(reason: string): Promise<number>;
}

/**
 * The stdio transport, reporting its own close exactly once. `serveStdio`
 * takes over `onclose`, so the close is observed by overriding `close()`,
 * which every path runs: stdin ending, a line over `maxBufferSize`, a stdout
 * failure and `handle.close()`.
 */
export class ObservedStdioTransport extends StdioServerTransport {
  readonly #onClosed: () => void;
  #reported = false;

  /**
   * Wrap the two streams as `StdioServerTransport` does, with a close hook.
   *
   * @param stdin - Stream carrying incoming MCP messages
   * @param stdout - Stream receiving outgoing MCP messages
   * @param options - Settings passed through to `StdioServerTransport`
   * @param options.maxBufferSize - Largest incoming line accepted before the transport closes
   * @param onClosed - Runs once, after the transport has closed
   */
  constructor(stdin: Readable, stdout: Writable, options: { maxBufferSize: number }, onClosed: () => void) {
    super(stdin, stdout, options);
    this.#onClosed = onClosed;
  }

  override async close(): Promise<void> {
    await super.close();
    if (this.#reported) return;
    this.#reported = true;
    this.#onClosed();
  }
}

/** What {@link serveMcp} composes. */
export interface ServeMcpOptions {
  /** Builds the instance for one era; throwing ends the server. */
  build: (era: ServerEra) => McpServer;
  /** The connection's transport; `serveStdio` starts and closes it. */
  transport: Transport;
  logger: Logger;
  /** Ends the server with a failure exit; called once, on the first factory failure. */
  fail: (reason: string) => void;
}

/**
 * Serve both protocol eras over one transport through `serveStdio`, serving
 * 2025-era clients too. An error the SDK reports out of band, after it has
 * already answered the offending message, is logged as
 * `server.protocol_error`. A factory that throws is logged once as
 * `server.factory_failed`, announced on stderr and handed to `fail`, while
 * the SDK answers the request in flight with `-32603`: a server that cannot
 * build an instance would otherwise fail every request and never exit.
 *
 * @param options - The per-era factory, the transport, the logger and the failure exit
 * @param options.build - Builds the instance for one era
 * @param options.transport - The connection's transport, started and closed by `serveStdio`
 * @param options.logger - Receives `server.protocol_error` and `server.factory_failed`
 * @param options.fail - Ends the server with a failure exit
 * @returns The handle that closes the connection
 */
export function serveMcp({ build, transport, logger, fail }: ServeMcpOptions): StdioServerHandle {
  // The SDK passes the factory's own error to onerror as well; it is logged once, as the factory failure.
  const factoryErrors = new WeakSet<Error>();
  let failed = false;
  return serveStdio(
    ({ era }) => {
      try {
        return build(era);
      } catch (thrown) {
        const error = thrown instanceof Error ? thrown : new Error(errorMessage(thrown));
        factoryErrors.add(error);
        if (!failed) {
          failed = true;
          const reason = errorMessage(error);
          logger.event("server.factory_failed", { era, reason });
          logger.notice(`archil-mcp: the MCP server could not be built for a ${era} client: ${reason}`);
          fail(reason);
        }
        throw error;
      }
    },
    {
      transport,
      legacy: "serve",
      onerror: (error) => {
        if (!factoryErrors.has(error)) logger.event("server.protocol_error", { reason: errorMessage(error) });
      },
    },
  );
}

/**
 * Open the runtime, load the bundled skill, serve both protocol eras over a
 * stdio transport and wire orderly shutdown.
 *
 * @param config - Resolved server configuration
 * @param io - Transport streams; defaults to the process stdio
 * @param io.stdin - Stream carrying incoming MCP messages
 * @param io.stdout - Stream receiving outgoing MCP messages
 * @param skillsRoot - Folder of bundled skills; the package's own, except in tests of a broken bundle
 * @param tuning - Internal timing overrides for tests and the live gate; never a user setting
 * @returns Handle for waiting on and closing the running server; `closed` resolves 1 when an instance could not be built
 * @throws {StartupError} When a prerequisite check fails or the bundled skill is missing or invalid, before the transport starts
 */
export async function startServer(
  config: ServerConfig,
  io: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream } = {
    stdin: process.stdin,
    stdout: process.stdout,
  },
  skillsRoot: string = bundledSkillsRoot(),
  tuning: RuntimeTuning = {},
): Promise<RunningServer> {
  const runtime = await openRuntime(config, "server", tuning);
  const { instanceId, logger } = runtime;
  try {
    // Loads from the package's own files, never from Archil; a broken bundle fails startup instead of serving no skill.
    // Loaded once here, before any transport exists; the factory only constructs instances around it.
    const skills = await loadBundledSkills(logger, skillsRoot);
    const deps: ServerDependencies = {
      backend: runtime.backend,
      defaults: { vcpuCount: config.vcpuCount, memSizeMib: config.memSizeMib, timeoutSeconds: config.timeoutSeconds },
      ...(config.instructions === undefined ? {} : { instructions: config.instructions }),
      outgoingMessageBytes: config.limits.outgoingMessageBytes,
      resultBytes: config.limits.resultBytes,
      logger,
      skills,
    };

    let resolveClosed: (code: number) => void = () => undefined;
    const closed = new Promise<number>((resolve) => {
      resolveClosed = resolve;
    });
    let handle: StdioServerHandle | undefined;
    let shuttingDown: Promise<number> | null = null;
    const shutdown = (reason: string, failure = false): Promise<number> => {
      shuttingDown ??= (async () => {
        logger.event("server.shutdown", { reason });
        const unresolved = await runtime.close(config.limits.shutdownGraceSeconds * 1000);
        await (handle?.close() ?? Promise.resolve()).catch((error: unknown) =>
          logger.event("server.close_failed", { reason: errorMessage(error) }),
        );
        if (unresolved > 0)
          logger.notice(
            `archil-mcp: cleanup is unconfirmed after ${config.limits.shutdownGraceSeconds} seconds. The ownership ledger was preserved for reconciliation.`,
          );
        logger.event("server.stopped", { unresolved });
        logger.close();
        const code = failure || unresolved > 0 ? 1 : 0;
        resolveClosed(code);
        return code;
      })();
      return shuttingDown;
    };

    const transport = new ObservedStdioTransport(
      io.stdin as Readable,
      io.stdout as Writable,
      { maxBufferSize: config.limits.incomingMessageBytes },
      () => void shutdown("stdin closed"),
    );
    handle = serveMcp({
      build: (era) => createServer(deps, era),
      transport,
      logger,
      fail: () => void shutdown("factory failed", true),
    });
    logger.event("server.ready", {
      instanceId,
      contract: contractVersion(),
      instructionChars: SERVER_INSTRUCTIONS.length,
      configuredInstructionChars: config.instructions?.length ?? 0,
    });
    const notice = overBudgetNotice(config.instructions);
    if (notice !== undefined) logger.notice(notice);
    // Load the Archil modules, check access and reconcile the ledger now, while the client is still
    // initializing. One turn of the event loop first lets an opening request already on stdin be
    // answered before module loading occupies the thread.
    setImmediate(() => runtime.prepare());
    return { instanceId, logger, closed, shutdown: (reason) => shutdown(reason) };
  } catch (error) {
    // Recorded like openRuntime's own failures, for clients that do not show the server's stderr.
    const failure = error instanceof StartupError ? error : new StartupError(errorMessage(error));
    logger.event("server.start_failed", { reason: failure.message });
    await runtime.close(0);
    logger.close();
    throw failure;
  }
}

/**
 * Connects an in-memory MCP client to the server composed exactly as
 * `startServer` composes it: `serveMcp` (the SDK's `serveStdio`) with the
 * per-era `createServer` factory and the bundled skill catalog, over fakes.
 * A legacy client opens with `initialize` (2025-11-25); a modern client is
 * pinned to 2026-07-28 and opens with `server/discover`, and declares the
 * Tasks extension only when asked to. The skill catalog is loaded once per
 * test file for each root.
 *
 * Also starts the real `startServer` in-process on stdio-shaped streams, with
 * a diagnostics log and unreachable Archil endpoints, for lifecycle tests.
 *
 * @summary In-memory MCP clients through serveMcp for either era, and in-process stdio servers
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import type { StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { DEFAULT_LIMITS, parseConfig, type ServerConfig } from "../../src/config.js";
import type { StartupDefaults } from "../../src/contracts.js";
import { FileTools } from "../../src/files.js";
import type { Logger } from "../../src/logging.js";
import { ObjectClient } from "../../src/object-client.js";
import { type RunningServer, serveMcp, startServer } from "../../src/serve.js";
import { createServer, type ServerDependencies, type ServerEra, type ToolBackend } from "../../src/server.js";
import { bundledSkillsRoot, loadBundledSkills } from "../../src/skills.js";
import { TokenCodec } from "../../src/tokens.js";
import { createHarness, type Harness, SilentLogger } from "./fakes.js";

/** The two stdio ends of a session: write one line to the server, then collect lines until a response arrives. */
export interface SessionIo {
  /** Send one JSON-RPC message, without its trailing newline. */
  write(line: string): void;
  /**
   * Wait for the response to request `id`.
   *
   * @returns Every line the server wrote since the previous call, in order, ending with that response
   */
  next(id: number): Promise<string[]>;
}

/**
 * Collect the server's stdout as lines and hand them out per response.
 *
 * @param stdin - Stream the server reads
 * @param stdout - Stream the server writes
 * @returns The session's view of the two streams
 */
export function sessionIo(stdin: PassThrough, stdout: PassThrough): SessionIo {
  const lines: string[] = [];
  let partial = "";
  let wake: (() => void) | null = null;
  stdout.setEncoding("utf8");
  stdout.on("data", (chunk: string) => {
    const parts = (partial + chunk).split("\n");
    partial = parts.pop() ?? "";
    lines.push(...parts);
    wake?.();
  });
  const responseIndex = (id: number): number =>
    lines.findIndex((line) => {
      const message = JSON.parse(line) as { id?: unknown; method?: unknown };
      return message.id === id && message.method === undefined;
    });
  return {
    write(line) {
      stdin.write(`${line}\n`);
    },
    async next(id) {
      for (;;) {
        const index = responseIndex(id);
        if (index >= 0) return lines.splice(0, index + 1);
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = null;
      }
    },
  };
}

/** How to build and connect one server and client. */
export interface ConnectOptions {
  /** The client's protocol era; `legacy` by default. */
  era?: ServerEra;
  /** Register `TasksClientExtension`, so every request declares the Tasks extension. */
  declareTasks?: boolean;
  /** Fakes to run against; by default a fresh harness, shut down and disposed on close. */
  harness?: Harness;
  /** Options for the fresh harness when `harness` is not given. */
  harnessOptions?: Parameters<typeof createHarness>[0];
  /** Backend accessor; by default the harness's manager and file tools over an object service that answers 503. */
  backend?: () => Promise<ToolBackend>;
  /** Startup defaults; 2 vCPUs, 4096 MiB and 600 seconds by default. */
  defaults?: StartupDefaults;
  /** The `instructions` setting. */
  instructions?: string;
  /** Bound on one serialized response; 16 MiB by default. */
  outgoingMessageBytes?: number;
  /** Bound on a rendered plain-text result. */
  resultBytes?: number;
  /** Folder of skill folders; the package's own by default. */
  skillsRoot?: string;
  /** The server's logger; the harness's by default. */
  logger?: Logger;
}

/** A connected client and what it runs against. */
export interface Connection {
  client: Client;
  /** The client's Tasks extension when `declareTasks` was set. */
  tasks: TasksClientExtension | undefined;
  harness: Harness;
  handle: StdioServerHandle;
  /** URLs the default object service was asked for. */
  requests: string[];
  /** Reasons passed to `serveMcp`'s `fail`. */
  failures: string[];
  /** How many times a tool call awaited the backend. */
  backendCalls(): number;
  close(): Promise<void>;
}

const catalogs = new Map<string, Promise<SkillCatalog>>();
const open: Connection[] = [];

/**
 * The bundled catalog for `root`, loaded on first use in this test file.
 *
 * @param root - Folder of skill folders
 * @returns The loaded catalog, shared by every server built in the file
 */
function catalogFor(root: string): Promise<SkillCatalog> {
  let catalog = catalogs.get(root);
  if (catalog === undefined) {
    catalog = loadBundledSkills(new SilentLogger(), root);
    catalogs.set(root, catalog);
  }
  return catalog;
}

/**
 * Build the server through `serveMcp` over an in-memory pair and connect a client of the chosen era.
 *
 * @param options - Era, Tasks declaration, fakes, backend and server settings
 * @returns The connected client and its fakes; {@link closeConnections} closes it
 */
export async function connectServer(options: ConnectOptions = {}): Promise<Connection> {
  const era = options.era ?? "legacy";
  const harness = options.harness ?? createHarness(options.harnessOptions);
  const requests: string[] = [];
  const failures: string[] = [];
  const objects = new ObjectClient({
    baseUrl: "https://s3.example.test",
    diskId: "dsk-test",
    apiKey: "key-secret-value",
    fetch: async (input) => {
      requests.push(String(input));
      return new Response(null, { status: 503 });
    },
  });
  const files = new FileTools(objects, DEFAULT_LIMITS, new TokenCodec());
  const backend = options.backend ?? (async () => ({ manager: harness.manager, files }));
  let backendCalls = 0;
  const deps: ServerDependencies = {
    backend: async () => {
      backendCalls++;
      return backend();
    },
    defaults: options.defaults ?? { vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 600 },
    ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
    outgoingMessageBytes: options.outgoingMessageBytes ?? 16 * 1024 * 1024,
    ...(options.resultBytes === undefined ? {} : { resultBytes: options.resultBytes }),
    logger: options.logger ?? harness.logger,
    skills: await catalogFor(options.skillsRoot ?? bundledSkillsRoot()),
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const handle = serveMcp({
    build: (serverEra) => createServer(deps, serverEra),
    transport: serverTransport,
    logger: deps.logger,
    fail: (reason) => failures.push(reason),
  });
  const tasks = options.declareTasks === true ? new TasksClientExtension() : undefined;
  const client = new Client(
    { name: "test-client", version: "1.0.0" },
    {
      ...(era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {}),
      ...(tasks === undefined ? {} : { extensions: [tasks] }),
    },
  );
  await client.connect(clientTransport);
  const connection: Connection = {
    client,
    tasks,
    harness,
    handle,
    requests,
    failures,
    backendCalls: () => backendCalls,
    async close() {
      await client.close();
      await handle.close();
      // A harness the caller passed in is the caller's to shut down.
      if (options.harness !== undefined) return;
      await harness.manager.shutdown(2000);
      harness.dispose();
    },
  };
  open.push(connection);
  return connection;
}

/** Close every connection opened since the last call; call it from `afterEach` or `afterAll`. */
export async function closeConnections(): Promise<void> {
  for (const connection of open.splice(0)) await connection.close();
}

/** A `startServer` process running in-process on stdio-shaped streams. */
export interface StdioServer {
  running: RunningServer;
  /** The server's stdin; end it to close the server. */
  stdin: PassThrough;
  /** Raw JSON-RPC lines to and from the server. */
  io: SessionIo;
  /** The diagnostics log's events so far, in order. */
  events(): Record<string, unknown>[];
}

/**
 * Start the real server in-process, as `main.ts` does, with its state, spool
 * and diagnostics log under `directory` and Archil endpoints that refuse
 * connections, so nothing leaves the machine.
 *
 * @param directory - Scratch folder the caller removes afterwards
 * @param adjust - Changes the parsed configuration before the server starts
 * @returns The running server and its streams
 */
export async function startStdioServer(
  directory: string,
  adjust: (config: ServerConfig) => ServerConfig = (config) => config,
): Promise<StdioServer> {
  const logFile = join(directory, "diag.jsonl");
  const config = parseConfig(
    [
      "--disk-id=dsk-test",
      `--state-dir=${join(directory, "state")}`,
      `--spool-dir=${directory}`,
      `--log=${logFile}`,
      "--base-url=https://127.0.0.1:9",
      "--s3-base-url=https://127.0.0.1:9",
      "--no-env-file",
    ],
    { ARCHIL_API_KEY: "key-test", HOME: directory },
    directory,
  );
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const running = await startServer(adjust(config), { stdin, stdout });
  return {
    running,
    stdin,
    io: sessionIo(stdin, stdout),
    events: () =>
      readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

/**
 * A 2025-era `initialize` request, as a JSON-RPC line.
 *
 * @param id - JSON-RPC ID the response will carry
 * @returns One line for the server's stdin, without its newline
 */
export function initializeRequest(id: number): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "raw-client", version: "1.0.0" } },
  });
}

/**
 * A 2026-07-28 `server/discover` request declaring the Tasks extension, as Claude Code opens, as a JSON-RPC line.
 *
 * @param id - JSON-RPC ID the response will carry
 * @returns One line for the server's stdin, without its newline
 */
export function discoverRequest(id: number): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "server/discover",
    params: {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "raw-client", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } },
      },
    },
  });
}

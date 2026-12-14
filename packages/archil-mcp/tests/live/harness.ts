/**
 * Shared harness for the live Archil suites.
 *
 * Credentials come from packages/archil-mcp/.env (parsed here, never printed)
 * or the process environment. Missing credentials fail the suite: a skipped
 * live gate is never a pass. Every suite drives the built server
 * (build/dist/src/main.js) over real stdio against a throwaway disk.
 *
 * @summary Shared credentials, server drivers and teardown helpers for live Archil test suites
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Archil, type Disk, type Sandbox } from "disk";

export const PACKAGE_ROOT = new URL("../../", import.meta.url).pathname;
export const MAIN = join(PACKAGE_ROOT, "build/dist/src/main.js");
export const PREFIX = "amcp-live";
export const OWNER_LABEL = "goodfoot-archil-mcp-owner";
export const EXECUTION_LABEL = "goodfoot-archil-mcp-execution";

export interface Credentials {
  apiKey: string;
  region: string;
}

/**
 * Reads the live-suite credentials from `.env` in the package root, with the process environment as fallback.
 *
 * @returns The API key and region used to create real Archil resources
 * @throws {Error} When either value is missing or the built server entry point does not exist
 */
export function loadCredentials(): Credentials {
  const file = join(PACKAGE_ROOT, ".env");
  const values: Record<string, string> = {};
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/u)) {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/u.exec(line);
      if (match === null) continue;
      const name = match[1] ?? "";
      let value = match[2] ?? "";
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
        value = value.slice(1, -1);
      values[name] = value;
    }
  }
  const apiKey = process.env.ARCHIL_API_KEY || values.ARCHIL_API_KEY;
  const region = process.env.ARCHIL_REGION || values.ARCHIL_REGION;
  if (!apiKey || !region)
    throw new Error(
      "Live suites require ARCHIL_API_KEY and ARCHIL_REGION (packages/archil-mcp/.env or the environment).",
    );
  if (!existsSync(MAIN)) throw new Error(`Build the package first: ${MAIN} is missing.`);
  return { apiKey, region };
}

/**
 * Creates an SDK client for the live account.
 *
 * @param credentials - API key and region from {@link loadCredentials}
 * @returns A client bound to that region
 */
export function archilClient(credentials: Credentials): Archil {
  return new Archil({ apiKey: credentials.apiKey, region: credentials.region });
}

/**
 * Creates a uniquely named disk that the suite later removes with {@link teardown}.
 *
 * @param archil - SDK client for the live account
 * @param label - Short suite label embedded in the disk name for manual cleanup
 * @returns The newly created disk
 */
export async function createDisk(archil: Archil, label: string): Promise<Disk> {
  const { disk } = await archil.disks.create({ name: `${PREFIX}-${label}-${Date.now()}` });
  return disk;
}

/**
 * Creates a fresh prefixed directory under the operating system temporary directory.
 *
 * @param label - Short label embedded in the directory name
 * @returns Absolute path of the created directory
 */
export function tempDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `${PREFIX}-${label}-`));
}

/**
 * An empty working directory for spawned CLIs. The package directory holds the
 * live `.env`, which the CLI would otherwise discover and load (or refuse, when
 * its permissions are loose); children must see only the settings a test gives.
 */
export const NEUTRAL_CWD = tempDir("cwd");

/**
 * Minimal environment for a spawned server: credentials plus PATH and HOME, so no other host settings leak in.
 *
 * @param credentials - API key and region exported as `ARCHIL_API_KEY` and `ARCHIL_REGION`
 * @returns Environment variables for the child process
 */
export function serverEnv(credentials: Credentials): Record<string, string> {
  return {
    ARCHIL_API_KEY: credentials.apiKey,
    ARCHIL_REGION: credentials.region,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? tmpdir(),
  };
}

/**
 * Reads the owner ID a server recorded in its state directory.
 *
 * @param stateDir - State directory containing `owner.json`
 * @returns The owner ID used to label sandboxes created by that server
 * @throws {Error} When `owner.json` lacks a string `ownerId`
 */
export function ownerIdOf(stateDir: string): string {
  const parsed: unknown = JSON.parse(readFileSync(join(stateDir, "owner.json"), "utf8"));
  if (typeof parsed !== "object" || parsed === null || !("ownerId" in parsed) || typeof parsed.ownerId !== "string")
    throw new Error("owner.json has no ownerId");
  return parsed.ownerId;
}

export type Result = Record<string, unknown> & { isError: boolean };

/** Tools whose results the live gates read in their verbose form by default. */
const VERBOSE_BY_DEFAULT = new Set(["exec_command", "read_process", "write_stdin", "terminate_process"]);

/** One MCP session over the built server's stdio, via the SDK client transport. */
export class LiveServer {
  readonly stateDir: string;
  private constructor(
    readonly client: Client,
    readonly transport: StdioClientTransport,
    stateDir: string,
    readonly stderrText: () => string,
  ) {
    this.stateDir = stateDir;
  }

  static async start(
    credentials: Credentials,
    diskId: string,
    extraArgs: string[] = [],
    stateDir: string = tempDir("state"),
  ): Promise<LiveServer> {
    let stderr = "";
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        MAIN,
        `--disk-id=${diskId}`,
        `--state-dir=${stateDir}`,
        `--log=${join(stateDir, "diag.jsonl")}`,
        ...extraArgs,
      ],
      cwd: NEUTRAL_CWD,
      env: serverEnv(credentials),
      stderr: "pipe",
    });
    // The transport hands out its stderr stream before start, so no early output is lost.
    transport.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const client = new Client({ name: "archil-mcp-live", version: "0.0.0" });
    await client.connect(transport);
    return new LiveServer(client, transport, stateDir, () => stderr);
  }

  get pid(): number {
    const pid = this.transport.pid;
    if (pid === null) throw new Error("the server process is not running");
    return pid;
  }

  get ownerId(): string {
    return ownerIdOf(this.stateDir);
  }

  /**
   * Call a tool. Execution tools return the verbose record unless the
   * arguments say otherwise, because the live gates assert on cleanup,
   * durability, cursors and state versions that the compact form omits when
   * they are as expected.
   *
   * @param name - Tool to call
   * @param args - Tool arguments
   * @returns The structured result with its isError flag
   */
  async call(name: string, args: Record<string, unknown>): Promise<Result> {
    const verbose = VERBOSE_BY_DEFAULT.has(name) && !("verbose" in args) ? { verbose: true } : {};
    const response = await this.client.callTool({ name, arguments: { ...args, ...verbose } }, { timeout: 120_000 });
    const structured = (response.structuredContent ?? {}) as Record<string, unknown>;
    return { ...structured, isError: response.isError === true };
  }

  /**
   * Poll an execution until `done` holds, following cursors and collecting output.
   *
   * @param start - Result of the call that started the execution
   * @param done - Predicate that ends polling when it returns true for the latest result
   * @param limitMs - Wall-clock budget in milliseconds before giving up
   * @returns The final result and all output text accumulated across polls
   * @throws {Error} When `limitMs` elapses before `done` holds
   */
  async until(
    start: Result,
    done: (result: Result) => boolean,
    limitMs = 300_000,
  ): Promise<{ last: Result; output: string }> {
    let last = start;
    let output = textOf(start);
    const deadline = Date.now() + limitMs;
    while (!done(last)) {
      if (Date.now() > deadline)
        throw new Error(`timed out waiting on ${String(start.executionId)}: ${JSON.stringify(last)}`);
      last = await this.call("read_process", {
        executionId: start.executionId,
        cursor: last.nextCursor,
        waitSeconds: 20,
        knownStateVersion: last.stateVersion,
      });
      if (last.isError) throw new Error(`read_process failed: ${JSON.stringify(last)}`);
      output += textOf(last);
    }
    return { last, output };
  }

  async complete(start: Result, limitMs?: number): Promise<{ last: Result; output: string }> {
    return this.until(start, (result) => result.observationComplete === true, limitMs);
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

/**
 * Joins the text of every output event in a tool result.
 *
 * @param result - Tool result that may carry an `output` event array
 * @returns Concatenated event data, empty when the result has no output
 */
export function textOf(result: Result): string {
  const output = result.output;
  if (!Array.isArray(output)) return "";
  return output.map((event: { data?: unknown }) => (typeof event.data === "string" ? event.data : "")).join("");
}

/**
 * Extracts the domain error code from a tool result.
 *
 * @param result - Tool result that may carry an `error` object
 * @returns The `error.code` string, or undefined when absent
 */
export function errorCode(result: Result): string | undefined {
  const error = result.error as { code?: unknown } | undefined;
  return typeof error?.code === "string" ? error.code : undefined;
}

/** A server driven with hand-written JSON-RPC, so stdin EOF and the exit status are observable. */
export class RawServer {
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, (message: Record<string, unknown>) => void>();
  stderr = "";
  /** Non-protocol stdout, such as --help and --version text. */
  stdoutText = "";
  readonly exited: Promise<number | null>;

  private constructor(readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      for (let newline = this.buffer.indexOf("\n"); newline !== -1; newline = this.buffer.indexOf("\n")) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        if (!line.startsWith("{")) {
          this.stdoutText += `${line}\n`;
          continue;
        }
        const message = JSON.parse(line) as Record<string, unknown>;
        const id = message.id;
        if (typeof id === "number") this.pending.get(id)?.(message);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
    this.exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  }

  static spawn(credentials: Credentials, args: string[]): RawServer {
    return new RawServer(
      spawn(process.execPath, [MAIN, ...args], { cwd: NEUTRAL_CWD, env: serverEnv(credentials), stdio: "pipe" }),
    );
  }

  request(method: string, params: Record<string, unknown>, timeoutMs = 120_000): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timed out; stderr: ${this.stderr}`)), timeoutMs);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(message);
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
  }

  async initialize(): Promise<Record<string, unknown>> {
    const response = await this.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "archil-mcp-live-raw", version: "0.0.0" },
    });
    this.notify("notifications/initialized");
    return response;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await this.request("tools/call", { name, arguments: args });
    const result = response.result as { structuredContent?: Record<string, unknown> } | undefined;
    if (result?.structuredContent === undefined)
      throw new Error(`tools/call ${name} failed: ${JSON.stringify(response)}`);
    return result.structuredContent;
  }

  endInput(): void {
    this.child.stdin.end();
  }
}

/**
 * Sandboxes still alive (not deleted) with the given labels.
 *
 * @param archil - SDK client for the live account
 * @param labels - Label key/values a sandbox must carry to be listed
 * @returns Matching sandboxes whose status is neither `deleted` nor `deleting`
 */
export async function liveSandboxes(archil: Archil, labels: Record<string, string>): Promise<Sandbox[]> {
  const sandboxes = await archil.sandboxes.list({ labels });
  return sandboxes.filter((sandbox) => sandbox.status !== "deleted" && sandbox.status !== "deleting");
}

/**
 * Best-effort teardown: retire every sandbox labelled with any of the owners, then delete the disk.
 *
 * @param archil - SDK client for the live account
 * @param owners - Owner IDs whose labelled sandboxes are stopped and deleted
 * @param disk - Disk to delete after retries, or undefined when none was created
 * @throws {Error} When the disk still cannot be deleted after five attempts
 */
export async function teardown(archil: Archil, owners: readonly string[], disk: Disk | undefined): Promise<void> {
  for (const owner of owners) {
    for (const sandbox of await liveSandboxes(archil, { [OWNER_LABEL]: owner }).catch(() => [])) {
      await sandbox.stop().catch(() => undefined);
      await sandbox.delete().catch(() => undefined);
    }
  }
  if (disk !== undefined) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await disk.delete();
        return;
      } catch {
        await sleep(3000);
      }
    }
    throw new Error(`could not delete disk ${disk.id}`);
  }
}

/**
 * Waits without blocking the event loop.
 *
 * @param ms - Delay in milliseconds
 * @returns A promise that resolves after the delay
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

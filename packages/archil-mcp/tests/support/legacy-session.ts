/**
 * The golden 2025-era session: one scripted JSON-RPC conversation played over
 * stdio-shaped streams against the server built over fakes, the frozen fixture
 * skill root and a fake object service that always answers 503. Its stdout
 * was captured once, from HEAD 724d9b1's own composition under SDK 2.4.0
 * before the move to `serveStdio`, by a one-off script deleted with that
 * composition. It is the witness that a 2025-era client still gets those bytes.
 *
 * Exactly three transforms exist, all declared here. `normalizeNoise`
 * replaces the values that differ between two runs of the same build
 * (execution IDs, elapsed seconds, cursor tokens) and is applied identically
 * when capturing and when comparing. `withLiveInstructions` and
 * `withLiveVersion` swap the captured `initialize` instructions and
 * `serverInfo.version` for the live `SERVER_INSTRUCTIONS` and
 * `SERVER_VERSION`, and are applied only when comparing, so neither an
 * instructions edit nor a release breaks the witness. Every other byte is
 * compared raw.
 *
 * @summary Golden legacy-session driver, its noise normalization and the live instructions and version substitutions
 */

import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { DEFAULT_LIMITS } from "../../src/config.js";
import { FileTools } from "../../src/files.js";
import { SERVER_INSTRUCTIONS } from "../../src/instructions.js";
import { ObjectClient } from "../../src/object-client.js";
import { ObservedStdioTransport, serveMcp } from "../../src/serve.js";
import { createServer, type ServerDependencies } from "../../src/server.js";
import { loadBundledSkills } from "../../src/skills.js";
import { TokenCodec } from "../../src/tokens.js";
import { SERVER_VERSION } from "../../src/version.js";
import { createHarness, FakeProcess, type Harness } from "./fakes.js";

/** The transcript captured from HEAD 724d9b1 under SDK 2.4.0; never hand-edited or recaptured. */
export const LEGACY_TRANSCRIPT_PATH = fileURLToPath(
  new URL("../fixtures/legacy-session.sdk-2.4.0.jsonl", import.meta.url),
);

/** A byte copy of the bundled skill as it was at capture, so later edits to the real bundle never touch the witness. */
export const FIXTURE_SKILLS_ROOT = fileURLToPath(new URL("../fixtures/skills/", import.meta.url));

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

/** The fakes behind a legacy session and the server dependencies built over them. */
export interface LegacySessionBackend {
  harness: Harness;
  deps: ServerDependencies;
}

/**
 * Build the server dependencies the golden session runs against: the fake
 * execution harness, whose first command prints `hello` and exits 0 and whose
 * second exits 7, file tools over an object service that answers 503, and the
 * frozen fixture skill.
 *
 * @returns The fakes, for disposal, and the dependencies to build the server from
 */
export async function legacySessionBackend(): Promise<LegacySessionBackend> {
  const harness = createHarness();
  let starts = 0;
  harness.serverless.onStart = () => {
    starts++;
    return starts === 1
      ? new FakeProcess().emit("stdout", "hello\n").finishLater({ status: "completed", exitCode: 0, reason: null })
      : new FakeProcess().emit("stderr", "failed\n").finishLater({ status: "completed", exitCode: 7, reason: null });
  };
  const objects = new ObjectClient({
    baseUrl: "https://s3.example.test",
    diskId: "dsk-test",
    apiKey: "key-secret-value",
    fetch: async () => new Response(null, { status: 503 }),
  });
  const backend = { manager: harness.manager, files: new FileTools(objects, DEFAULT_LIMITS, new TokenCodec()) };
  return {
    harness,
    deps: {
      backend: async () => backend,
      defaults: { vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 600 },
      outgoingMessageBytes: 16 * 1024 * 1024,
      logger: harness.logger,
      skills: await loadBundledSkills(harness.logger, FIXTURE_SKILLS_ROOT),
    },
  };
}

/** A running server on stdio-shaped streams, with the session's view of them. */
export interface StdioSession {
  io: SessionIo;
  /** End stdin and release the fakes. */
  close(): Promise<void>;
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

/**
 * Serve the legacy session the way `startServer` composes the server:
 * `serveMcp` over an `ObservedStdioTransport` with `maxBufferSize`, building
 * each instance with `createServer` for the era the client opens with.
 *
 * @returns The running session
 */
export async function startLegacySession(): Promise<StdioSession> {
  const { harness, deps } = await legacySessionBackend();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const transport = new ObservedStdioTransport(
    stdin,
    stdout,
    { maxBufferSize: DEFAULT_LIMITS.incomingMessageBytes },
    () => undefined,
  );
  const handle = serveMcp({
    build: (era) => createServer(deps, era),
    transport,
    logger: harness.logger,
    // A factory failure answers -32603, which the transcript comparison reports.
    fail: () => undefined,
  });
  return {
    io: sessionIo(stdin, stdout),
    async close() {
      await handle.close();
      await harness.manager.shutdown(2000);
      harness.dispose();
    },
  };
}

/**
 * The execution ID on the first line of a rendered tool result.
 *
 * @param response - The JSON-RPC response line carrying the result
 * @returns The raw `exe-…` handle, as later calls in the session must send it
 * @throws {Error} When the result names no execution
 */
function executionIdIn(response: string): string {
  const message = JSON.parse(response) as { result?: { content?: { text?: string }[] } };
  const match = /^Execution: (\S+)/u.exec(message.result?.content?.[0]?.text ?? "");
  if (match?.[1] === undefined) throw new Error(`no execution ID in ${response}`);
  return match[1];
}

/**
 * Play the golden session, one request at a time, each awaited before the
 * next is sent.
 *
 * @param io - The two ends of the server's stdio
 * @returns Every line the server wrote, notifications included, in order
 */
export async function runLegacySession(io: SessionIo): Promise<string[]> {
  const transcript: string[] = [];
  let nextId = 0;
  const request = async (method: string, params?: Record<string, unknown>): Promise<string[]> => {
    const id = ++nextId;
    io.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }));
    const lines = await io.next(id);
    transcript.push(...lines);
    return lines;
  };
  const call = (name: string, args: Record<string, unknown>) => request("tools/call", { name, arguments: args });

  await request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "golden-client", version: "1.0.0" },
  });
  io.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  await request("tools/list");
  await request("resources/list");
  await request("resources/templates/list");
  await request("resources/read", { uri: "skill://archil-mcp/SKILL.md" });
  await request("resources/read", { uri: "skill://missing/SKILL.md" });
  await request("skills/list");
  await request("skills/get", { uri: "skill://archil-mcp/SKILL.md" });
  const hello = await call("exec_command", { command: "echo hello", timeoutSeconds: 60 });
  const first = executionIdIn(hello.at(-1) ?? "");
  await call("exec_command", { command: "echo failed >&2; exit 7", timeoutSeconds: 60 });
  await call("exec_command", { command: "true", vcpuCount: 0 });
  await call("read_process", { executionId: first, until: "exit" });
  await call("read_process", { executionId: "exe-0123456789ab-0011223344556677" });
  await call("read_process", { executionId: "exe-othertag-0011223344556677" });
  await call("list_processes", {});
  await call("terminate_process", { executionId: first });
  await call("stat_file", { path: "notes.txt" });
  await call("no_such_tool", {});
  await request("tasks/get", { taskId: "task-1" });
  await request("ping");
  return transcript;
}

/**
 * Replace the values that differ between two runs of the same build:
 * execution IDs become `exe-#<n>` numbered by first appearance, elapsed
 * seconds in status phrases become `<s>`, and cursor values become `<cursor>`.
 * Applied identically when capturing and when comparing.
 *
 * @param lines - Transcript lines, in order
 * @returns The lines with only those values replaced
 */
export function normalizeNoise(lines: readonly string[]): string[] {
  const ids = new Map<string, string>();
  return lines.map((line) =>
    line
      .replace(/exe-0123456789ab-[0-9a-f]{16}/gu, (id) => {
        const known = ids.get(id);
        if (known !== undefined) return known;
        const label = `exe-#${ids.size + 1}`;
        ids.set(id, label);
        return label;
      })
      .replace(/\b(in|for|after) \d+(?:\.\d+)?s\b/gu, "$1 <s>")
      .replace(/(Next cursor: |restartCursor: )[^\s"\\]+/gu, "$1<cursor>"),
  );
}

/**
 * Replace the only occurrence of `needle` in a transcript.
 *
 * @param lines - Transcript lines
 * @param needle - Exact serialized text to replace
 * @param replacement - Text put in its place
 * @param what - Names the value in the error
 * @returns The lines with that one occurrence replaced
 * @throws {Error} When `needle` does not occur exactly once across all lines
 */
function replaceOnce(lines: readonly string[], needle: string, replacement: string, what: string): string[] {
  const occurrences = lines.reduce((count, line) => count + line.split(needle).length - 1, 0);
  if (occurrences !== 1) throw new Error(`the captured ${what} occur ${occurrences} times, not once`);
  return lines.map((line) => line.replace(needle, () => replacement));
}

/**
 * Swap the `initialize` instructions captured in the fixture for today's
 * `SERVER_INSTRUCTIONS`, so a change to the built-in instructions never
 * breaks the witness. Applied only when comparing.
 *
 * @param fixtureLines - The captured transcript lines
 * @param instructions - The value put in place; the live built-in instructions by default
 * @returns The lines with the captured instructions replaced
 * @throws {Error} When the captured instructions do not occur exactly once
 */
export function withLiveInstructions(
  fixtureLines: readonly string[],
  instructions: string = SERVER_INSTRUCTIONS,
): string[] {
  const captured = JSON.stringify(capturedInstructions(fixtureLines));
  return replaceOnce(fixtureLines, captured, JSON.stringify(instructions), "instructions");
}

/**
 * Swap the `initialize` result's captured `serverInfo.version` for today's
 * `SERVER_VERSION`, so a release, which bumps the manifest version, never
 * breaks the witness. Applied only when comparing.
 *
 * @param fixtureLines - The captured transcript lines
 * @param version - The value put in place; the live package version by default
 * @returns The lines with the captured version replaced
 * @throws {Error} When the captured `serverInfo` does not occur exactly once
 */
export function withLiveVersion(fixtureLines: readonly string[], version: string = SERVER_VERSION): string[] {
  const serverInfo = capturedServerInfo(fixtureLines);
  return replaceOnce(
    fixtureLines,
    `"serverInfo":${JSON.stringify(serverInfo)}`,
    `"serverInfo":${JSON.stringify({ ...serverInfo, version })}`,
    "serverInfo",
  );
}

/**
 * The `serverInfo` of the `initialize` result in a transcript, with its keys in wire order.
 *
 * @param lines - Transcript lines whose first line answers `initialize`
 * @returns The server's name and version as the server sent them
 * @throws {Error} When the first line carries no `serverInfo` with a string version
 */
export function capturedServerInfo(lines: readonly string[]): { name: string; version: string } {
  const message = JSON.parse(lines[0] ?? "{}") as { result?: { serverInfo?: { name?: unknown; version?: unknown } } };
  const serverInfo = message.result?.serverInfo;
  if (typeof serverInfo?.name !== "string" || typeof serverInfo.version !== "string")
    throw new Error("the first line is not an initialize result with serverInfo");
  return serverInfo as { name: string; version: string };
}

/**
 * The `instructions` value of the `initialize` result in a transcript.
 *
 * @param lines - Transcript lines whose first line answers `initialize`
 * @returns The instructions string
 * @throws {Error} When the first line carries no instructions
 */
export function capturedInstructions(lines: readonly string[]): string {
  const message = JSON.parse(lines[0] ?? "{}") as { result?: { instructions?: unknown } };
  const instructions = message.result?.instructions;
  if (typeof instructions !== "string") throw new Error("the first line is not an initialize result with instructions");
  return instructions;
}

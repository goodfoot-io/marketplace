import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import manifest from "../package.json" with { type: "json" };
import { COPY_USAGE, INIT_USAGE, SHELL_USAGE, USAGE } from "../src/config.js";
import { SERVER_INSTRUCTIONS } from "../src/instructions.js";

/**
 * Spawns the real entry point from source with a controlled environment and an empty working directory, so exit
 * codes (0 for help and version, 2 for usage errors, 1 for startup failures), stdout and stderr are observed as a
 * user would see them.
 *
 * @summary End-to-end tests of the CLI process: exit codes and output streams
 */

const PACKAGE = new URL("..", import.meta.url).pathname;
const SECRET = "key-cli-test-secret-0123456789";

interface Outcome {
  code: number | null;
  stdout: string;
  stderr: string;
}

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), "archil-mcp-cli-"));
  directories.push(directory);
  return directory;
}

interface Launched {
  /** The running process; its stdin stays open until the test ends it. */
  child: ChildProcessWithoutNullStreams;
  /** Settles with the exit code and the collected output once the process closes. */
  outcome: Promise<Outcome>;
  /**
   * Send an MCP `initialize` request and wait for its response.
   *
   * @returns Resolves once stdout carries the response; rejects with stderr if the process exits first
   */
  initialize(): Promise<void>;
}

/**
 * Start the CLI from source with a controlled environment, leaving stdin open.
 *
 * @param args - Command-line arguments passed after the entry point
 * @param env - Environment variables added to a minimal base of `PATH` and a scratch `HOME`
 * @returns The process, its eventual outcome and a way to initialize it over stdio
 */
function launch(args: string[], env: Record<string, string> = {}): Launched {
  // An empty working directory: the package directory holds a live .env that must not be read.
  const child = spawn(
    process.execPath,
    ["--import", import.meta.resolve("tsx/esm"), join(PACKAGE, "src/main.ts"), ...args],
    {
      cwd: scratch(),
      env: { PATH: process.env.PATH ?? "", HOME: scratch(), ...env },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const outcome = new Promise<Outcome>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  const initialize = (): Promise<void> => {
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "cli-test", version: "0" } },
      })}\n`,
    );
    return new Promise((resolve, reject) => {
      const answered = (): void => {
        if (!stdout.includes('"id":1')) return;
        child.stdout.off("data", answered);
        resolve();
      };
      child.stdout.on("data", answered);
      answered();
      void outcome.then((ended) => reject(new Error(`exited ${ended.code} before initialize: ${ended.stderr}`)));
    });
  };
  return { child, outcome, initialize };
}

/**
 * Run the CLI from source with a controlled environment and closed stdin.
 *
 * @param args - Command-line arguments passed after the entry point
 * @param env - Environment variables added to a minimal base of `PATH` and a scratch `HOME`
 * @returns The exit code (null if killed by a signal) with the collected stdout and stderr
 */
function run(args: string[], env: Record<string, string> = {}): Promise<Outcome> {
  const launched = launch(args, env);
  launched.child.stdin.end();
  return launched.outcome;
}

describe("informational commands", () => {
  it.each([["--help"], ["-h"]])("%s prints usage to stdout and exits 0 without credentials", async (flag) => {
    const outcome = await run([flag]);
    expect(outcome).toEqual({ code: 0, stdout: `${USAGE}\n`, stderr: "" });
  });

  it("--version prints the package version and exits 0 without credentials", async () => {
    expect(await run(["--version"])).toEqual({ code: 0, stdout: `${manifest.version}\n`, stderr: "" });
  });
});

describe("archil-mcp init", () => {
  it("prints its usage without credentials", async () => {
    expect(await run(["init", "--help"])).toEqual({ code: 0, stdout: `${INIT_USAGE}\n`, stderr: "" });
  });

  it("exits 2 without a terminal and for any option", async () => {
    expect(await run(["init"])).toEqual({
      code: 2,
      stdout: "",
      stderr: "archil-mcp init: init is interactive; run it in a terminal.\n",
    });
    expect(await run(["init", "--disk-id=dsk-1"])).toEqual({
      code: 2,
      stdout: "",
      stderr: "archil-mcp init: init takes no options; it asks for everything it needs.\n",
    });
  });
});

describe("configuration errors exit 2", () => {
  it.each([
    [
      [],
      { ARCHIL_DISK_ID: "dsk-abc123" },
      "archil-mcp: ARCHIL_API_KEY is required: set it in the environment or in a .env.archil or .env file, or run archil-mcp init.\n",
    ],
    [
      [],
      { ARCHIL_API_KEY: SECRET },
      "archil-mcp: specify an existing disk with --disk-id, ARCHIL_DISK_ID or diskId in an archil-mcp.json file.\n",
    ],
    [
      ["--disk-id=dsk-abc123", "--max-wait-seconds=51"],
      { ARCHIL_API_KEY: SECRET },
      "archil-mcp: --max-wait-seconds must be an integer from 0 to 50.\n",
    ],
    [
      ["--disk-id=dsk-abc123", "--region=gcp-us-central1"],
      { ARCHIL_API_KEY: SECRET },
      "archil-mcp: public gcp-us-central1 supports disk storage only. Select a disk in a public compute region or a compute-enabled BYOC deployment.\n",
    ],
    [
      ["--disk-id=dsk-abc123", "--base-url=https://control.example.test"],
      { ARCHIL_API_KEY: SECRET },
      "archil-mcp: a custom control endpoint requires --s3-base-url, ARCHIL_S3_BASE_URL or s3BaseUrl.\n",
    ],
    [
      ["--disk-id=dsk-abc123", "--base-image=debian:bookworm", "--image-id=img-example"],
      { ARCHIL_API_KEY: SECRET },
      "archil-mcp: select one of --base-image and --image-id.\n",
    ],
  ])("%j with %j", async (args, env, stderr) => {
    expect(await run(args, env)).toEqual({ code: 2, stdout: "", stderr });
  });
});

/**
 * Run the MCP server from source, send initialize and one tools/call over
 * stdio, then close stdin and collect the result.
 *
 * @param args - Command-line arguments passed after the entry point
 * @param env - Environment variables added to a minimal base of `PATH` and a scratch `HOME`
 * @param tool - Tool name and arguments for the single call
 * @param tool.name - Tool to call after initialization
 * @param tool.arguments - Arguments for that tool
 * @returns The initialize and tool-call responses, plus the exit code and streams after stdin closes
 */
function session(
  args: string[],
  env: Record<string, string>,
  tool: { name: string; arguments: Record<string, unknown> },
): Promise<
  Outcome & {
    initialize: unknown;
    call: { result?: { isError?: boolean; content?: { type: string; text: string }[]; structuredContent?: unknown } };
  }
> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", import.meta.resolve("tsx/esm"), join(PACKAGE, "src/main.ts"), ...args],
      {
        cwd: scratch(),
        env: { PATH: process.env.PATH ?? "", HOME: scratch(), ...env },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const responses = new Map<number, unknown>();
    let pending = "";
    let stdout = "";
    let stderr = "";
    const send = (message: Record<string, unknown>): void => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      pending += chunk.toString("utf8");
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        const message = JSON.parse(pending.slice(0, end)) as { id?: number };
        pending = pending.slice(end + 1);
        if (typeof message.id !== "number") continue;
        responses.set(message.id, message);
        if (message.id === 1) {
          send({ method: "notifications/initialized" });
          send({ id: 2, method: "tools/call", params: tool });
        } else if (message.id === 2) child.stdin.end();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({
        code,
        stdout,
        stderr,
        initialize: responses.get(1),
        call: responses.get(2) as {
          result?: { isError?: boolean; content?: { type: string; text: string }[]; structuredContent?: unknown };
        },
      }),
    );
    send({
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cli-test", version: "0" } },
    });
  });
}

describe("Archil check failures are tool errors", () => {
  const unreachable = ["--base-url=https://127.0.0.1:9", "--s3-base-url=https://127.0.0.1:9"];

  it("initializes, then reports an unreachable control service as the tool's error without the key", async () => {
    const state = scratch();
    const outcome = await session(
      ["--disk-id=dsk-abc123", `--state-dir=${state}`, ...unreachable],
      { ARCHIL_API_KEY: SECRET },
      { name: "list_files", arguments: { path: "/mnt/archil" } },
    );
    expect(outcome.initialize).toMatchObject({ result: { serverInfo: { name: "archil" } } });
    expect(outcome.call.result?.isError).toBe(true);
    expect(outcome.call.result?.structuredContent).toBeUndefined();
    const text = outcome.call.result?.content?.[0]?.text ?? "";
    expect(text).toMatch(
      /^Error RESOURCE_UNAVAILABLE: the Archil control service could not verify disk dsk-abc123: .+/u,
    );
    expect(text).toContain("\nRecovery: ");
    // The operator also sees the failure on stderr; stdin closing ends the server normally.
    expect(outcome.stderr).toMatch(/archil-mcp: the Archil control service could not verify disk dsk-abc123: /u);
    expect(outcome.code).toBe(0);
    expect(`${outcome.stdout}${outcome.stderr}`).not.toContain(SECRET);
  });
});

describe("configured instructions", () => {
  const unreachable = ["--base-url=https://127.0.0.1:9", "--s3-base-url=https://127.0.0.1:9"];

  it("sends the config file's instructions after the built-in text in the initialize response", async () => {
    const file = join(scratch(), "archil-mcp.json");
    writeFileSync(
      file,
      JSON.stringify({ diskId: "dsk-abc123", instructions: "Build with make from /mnt/archil/app." }),
    );
    const outcome = await session(
      [`--config=${file}`, `--state-dir=${scratch()}`, ...unreachable],
      { ARCHIL_API_KEY: SECRET },
      { name: "list_processes", arguments: {} },
    );
    expect(outcome.initialize).toMatchObject({
      result: {
        instructions: expect.stringMatching(
          /^Shell and files on a remote Archil disk.*\n\nBuild with make from \/mnt\/archil\/app\.$/su,
        ),
      },
    });
  });
});

describe("instruction budget notice", () => {
  const unreachable = ["--base-url=https://127.0.0.1:9", "--s3-base-url=https://127.0.0.1:9"];
  const NOTICE =
    /archil-mcp: the built-in and configured instructions total (\d+) characters; Claude Code accepts 4096/u;

  const start = async (instructions: string) => {
    const file = join(scratch(), "archil-mcp.json");
    writeFileSync(file, JSON.stringify({ diskId: "dsk-abc123", instructions }));
    return session(
      [`--config=${file}`, `--state-dir=${scratch()}`, ...unreachable],
      { ARCHIL_API_KEY: SECRET },
      { name: "list_processes", arguments: {} },
    );
  };

  it("warns the operator on stderr when the built-in and configured text pass Claude Code's limit", async () => {
    const outcome = await start("x".repeat(3000));
    expect(NOTICE.exec(outcome.stderr)?.[1]).toBe(String(SERVER_INSTRUCTIONS.length + 2 + 3000));
    expect(outcome.code).toBe(0);
  });

  it("stays silent under the limit", async () => {
    const outcome = await start("Build with make from /mnt/archil/app.");
    expect(outcome.stderr).not.toMatch(NOTICE);
    expect(outcome.code).toBe(0);
  });
});

describe("shared state directory", () => {
  const unreachable = ["--base-url=https://127.0.0.1:9", "--s3-base-url=https://127.0.0.1:9"];

  it("starts a second server on the state directory of a running one", async () => {
    const state = scratch();
    const args = ["--disk-id=dsk-abc123", `--state-dir=${state}`, ...unreachable];
    const first = launch(args, { ARCHIL_API_KEY: SECRET });
    try {
      await first.initialize();
      const second = launch(args, { ARCHIL_API_KEY: SECRET });
      await second.initialize();
      second.child.stdin.end();
      expect((await second.outcome).code).toBe(0);
    } finally {
      first.child.stdin.end();
    }
    expect((await first.outcome).code).toBe(0);
  });
});

describe("bundled skill", () => {
  const unreachable = ["--base-url=https://127.0.0.1:9", "--s3-base-url=https://127.0.0.1:9"];

  it("answers skills/list with the bundled skill while Archil is unreachable", async () => {
    const server = launch(["--disk-id=dsk-abc123", `--state-dir=${scratch()}`, ...unreachable], {
      ARCHIL_API_KEY: SECRET,
    });
    let listed: unknown;
    try {
      await server.initialize();
      listed = await new Promise<unknown>((resolve, reject) => {
        let pending = "";
        server.child.stdout.on("data", (chunk: Buffer) => {
          pending += chunk.toString("utf8");
          for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
            const message = JSON.parse(pending.slice(0, end)) as { id?: number };
            pending = pending.slice(end + 1);
            if (message.id === 2) resolve(message);
          }
        });
        void server.outcome.then((ended) =>
          reject(new Error(`exited ${ended.code} before skills/list: ${ended.stderr}`)),
        );
        server.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
        server.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "skills/list", params: {} })}\n`);
      });
    } finally {
      server.child.stdin.end();
    }
    expect(listed).toMatchObject({ result: { skills: [{ uri: "skill://archil-mcp/SKILL.md" }] } });
    expect((listed as { result: { skills: unknown[] } }).result.skills).toHaveLength(1);
    expect((await server.outcome).code).toBe(0);
  });
});

describe("protocol eras", () => {
  const unreachable = ["--base-url=https://127.0.0.1:9", "--s3-base-url=https://127.0.0.1:9"];

  it("answers a 2026-07-28 server/discover with the Tasks and Skills extensions, then exits 0 when stdin ends", async () => {
    const server = launch(["--disk-id=dsk-abc123", `--state-dir=${scratch()}`, ...unreachable], {
      ARCHIL_API_KEY: SECRET,
    });
    let discovered: unknown;
    try {
      discovered = await new Promise<unknown>((resolve, reject) => {
        let pending = "";
        server.child.stdout.on("data", (chunk: Buffer) => {
          pending += chunk.toString("utf8");
          for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
            const message = JSON.parse(pending.slice(0, end)) as { id?: number };
            pending = pending.slice(end + 1);
            if (message.id === 1) resolve(message);
          }
        });
        void server.outcome.then((ended) =>
          reject(new Error(`exited ${ended.code} before server/discover: ${ended.stderr}`)),
        );
        // Claude Code opens a 2026-07-28 session this way, declaring the Tasks extension.
        server.child.stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "server/discover",
            params: {
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientInfo": { name: "cli-test", version: "0" },
                "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } },
              },
            },
          })}\n`,
        );
      });
    } finally {
      server.child.stdin.end();
    }
    expect(discovered).toMatchObject({
      result: {
        supportedVersions: expect.arrayContaining(["2026-07-28"]),
        capabilities: {
          extensions: {
            "io.modelcontextprotocol/tasks": {},
            "io.modelcontextprotocol/skills": { directoryRead: true },
          },
        },
      },
    });
    expect((await server.outcome).code).toBe(0);
  });
});

describe("startup failures exit 1", () => {
  const unreachable = ["--base-url=https://127.0.0.1:9", "--s3-base-url=https://127.0.0.1:9"];

  it("refuses a state directory bound to another disk and leaves it untouched", async () => {
    const state = scratch();
    // Bind the directory to dsk-first by letting a start acquire it; closed stdin then ends that server.
    const first = await run(["--disk-id=dsk-first", `--state-dir=${state}`, ...unreachable], {
      ARCHIL_API_KEY: SECRET,
    });
    expect(first.code).toBe(0);
    const target = readFileSync(join(state, "target.json"), "utf8");
    const outcome = await run(["--disk-id=dsk-other", `--state-dir=${state}`, ...unreachable], {
      ARCHIL_API_KEY: SECRET,
    });
    expect(outcome).toEqual({
      code: 1,
      stdout: "",
      stderr:
        "archil-mcp: the requested disk differs from this state directory's cleanup target. Its ledgers were preserved. Use a separate --state-dir for this disk.\n",
    });
    expect(readFileSync(join(state, "target.json"), "utf8")).toBe(target);
  });

  it("fails on an unsafe diagnostics destination before contacting Archil", async () => {
    const state = scratch();
    const logDirectory = join(scratch(), "missing");
    const outcome = await run(
      ["--disk-id=dsk-abc123", `--state-dir=${state}`, `--log=${join(logDirectory, "log.jsonl")}`, ...unreachable],
      { ARCHIL_API_KEY: SECRET },
    );
    expect(outcome.code).toBe(1);
    expect(outcome.stdout).toBe("");
    expect(outcome.stderr).not.toContain(SECRET);
  });
});

describe("archil-mcp shell", () => {
  const unreachable = ["--base-url=https://127.0.0.1:9", "--s3-base-url=https://127.0.0.1:9"];

  it.each([["--help"], ["-h"]])("shell %s prints the shell usage and exits 0 without credentials", async (flag) => {
    expect(await run(["shell", flag])).toEqual({ code: 0, stdout: `${SHELL_USAGE}\n`, stderr: "" });
  });

  it.each([
    [["shell", "extra"], { ARCHIL_API_KEY: SECRET }, 'archil-mcp: unexpected argument "extra".\n'],
    [
      ["shell", "--disk-id=dsk-abc123", "--bogus=1"],
      { ARCHIL_API_KEY: SECRET },
      "archil-mcp: unknown option --bogus.\n",
    ],
    [
      ["shell", "--disk-id=dsk-abc123"],
      {},
      "archil-mcp: ARCHIL_API_KEY is required: set it in the environment or in a .env.archil or .env file, or run archil-mcp init.\n",
    ],
  ])("%j is a usage error (exit 2)", async (args, env, stderr) => {
    expect(await run(args, env)).toEqual({ code: 2, stdout: "", stderr });
  });

  it("accepts --command only after the shell word", async () => {
    const outcome = await run(["--disk-id=dsk-abc123", "--command=ls"], { ARCHIL_API_KEY: SECRET });
    expect(outcome).toEqual({ code: 2, stdout: "", stderr: "archil-mcp: unknown option --command.\n" });
  });

  it("exits 1 with a sanitized message when a prerequisite fails", async () => {
    const state = scratch();
    const outcome = await run(
      ["shell", "--disk-id=dsk-abc123", `--state-dir=${state}`, "--command=ls", ...unreachable],
      {
        ARCHIL_API_KEY: SECRET,
      },
    );
    expect(outcome.code).toBe(1);
    expect(outcome.stdout).toBe("");
    expect(outcome.stderr).toMatch(/^archil-mcp: the Archil control service could not verify disk dsk-abc123: .+\n$/u);
    expect(outcome.stderr).not.toContain(SECRET);
  });

  it("starts beside a server that holds the same state directory", async () => {
    const state = scratch();
    const server = launch(["--disk-id=dsk-abc123", `--state-dir=${state}`, ...unreachable], {
      ARCHIL_API_KEY: SECRET,
    });
    try {
      await server.initialize();
      // `pwd` is a built-in, so the shell needs no Archil access to answer it.
      const outcome = await run(
        ["shell", "--disk-id=dsk-abc123", `--state-dir=${state}`, "--command=pwd", ...unreachable],
        {
          ARCHIL_API_KEY: SECRET,
        },
      );
      expect(outcome).toEqual({ code: 0, stdout: "/mnt/archil\n", stderr: "" });
    } finally {
      server.child.stdin.end();
    }
    expect((await server.outcome).code).toBe(0);
  });
});

describe("archil-mcp shell signals", () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => (server === undefined ? resolve() : server.close(() => resolve())));
    server = undefined;
  });

  /**
   * Run `shell --command` against a local endpoint that accepts connections
   * and never answers, and send `signal` once the shell's first connection has
   * arrived, when its signal handlers are installed and a command is waiting.
   * The connections are then dropped so the pending check fails and the shell
   * can finish closing.
   *
   * @param signal - Signal sent to the shell process
   * @returns The exit code (null if the signal killed the process) and stderr
   */
  async function signalled(signal: NodeJS.Signals): Promise<{ code: number | null; stderr: string }> {
    let onConnection: () => void = () => undefined;
    const connected = new Promise<void>((resolve) => {
      onConnection = resolve;
    });
    const sockets = new Set<Socket>();
    let dropping = false;
    const listening = createServer((socket) => {
      socket.on("error", () => undefined);
      if (dropping) socket.destroy();
      else sockets.add(socket);
      onConnection();
    });
    server = listening;
    await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
    const address = listening.address();
    const url = `https://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
    const child = spawn(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx/esm"),
        join(PACKAGE, "src/main.ts"),
        "shell",
        "--disk-id=dsk-abc123",
        `--base-url=${url}`,
        `--s3-base-url=${url}`,
        "--command=true",
      ],
      {
        cwd: scratch(),
        env: { PATH: process.env.PATH ?? "", HOME: scratch(), ARCHIL_API_KEY: SECRET },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const closed = new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code));
    });
    await connected;
    child.kill(signal);
    await new Promise((resolve) => setTimeout(resolve, 200));
    dropping = true;
    for (const socket of sockets) socket.destroy();
    return { code: await closed, stderr };
  }

  it.each([
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const)(
    "%s ends --command with status %i, not the status of earlier lines",
    async (signal, status) => {
      const outcome = await signalled(signal);
      expect(outcome.code).toBe(status);
      expect(outcome.stderr).toContain(`archil-mcp: stopped by ${signal}.`);
      expect(outcome.stderr).not.toContain(SECRET);
    },
    30_000,
  );
});

describe("archil-mcp cp", () => {
  it("prints its usage without credentials", async () => {
    expect(await run(["cp", "--help"])).toEqual({ code: 0, stdout: `${COPY_USAGE}\n`, stderr: "" });
  });

  it("exits 2 for a usage error without contacting anything", async () => {
    expect(await run(["cp", "a", "b"], { ARCHIL_API_KEY: SECRET, ARCHIL_DISK_ID: "dsk-abc123" })).toEqual({
      code: 2,
      stdout: "",
      stderr:
        'archil-mcp cp: one side must be on the disk: write disk paths as archil:PATH ("a" and "b" are both local).\n',
    });
    expect(await run(["cp", "a", "archil:b"], { ARCHIL_DISK_ID: "dsk-abc123" })).toEqual({
      code: 2,
      stdout: "",
      stderr:
        "archil-mcp cp: ARCHIL_API_KEY is required: set it in the environment or in a .env.archil or .env file, or run archil-mcp init.\n",
    });
  });
});

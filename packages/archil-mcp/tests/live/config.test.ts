/**
 * Live gate for `archil-mcp.json`: a project file alone names the disk for
 * `cp`, `shell` and the MCP server; a user file under $HOME/.config supplies
 * region and machine size beneath the project file; an explicit --config
 * file replaces discovery; a file's cp section applies its excludes; a
 * file's path setting puts a disk directory on PATH; the env setting,
 * merged across the user and project files, reaches commands on both routes
 * beneath a call's own env; and commandUser file-owner runs commands on both
 * routes as the file owner, so the files they create get that owner.
 *
 * Every child gets a throwaway HOME and working directory, no ARCHIL_DISK_ID
 * and (where a file supplies it) no ARCHIL_REGION, so only the files under
 * test can provide those settings.
 *
 * @summary Live gate for archil-mcp.json discovery, precedence, the cp section and the path, env and commandUser settings
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Archil, Disk } from "disk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  archilClient,
  type Credentials,
  createDisk,
  loadCredentials,
  MAIN,
  ownerIdOf,
  type Result,
  sleep,
  teardown,
  tempDir,
  textOf,
} from "./harness.js";

let credentials: Credentials;
let archil: Archil;
let disk: Disk;
const homes: string[] = [];

beforeAll(async () => {
  credentials = loadCredentials();
  archil = archilClient(credentials);
  disk = await createDisk(archil, "config");
});

afterAll(async () => {
  // Default state directories live under each throwaway HOME.
  const owners: string[] = [];
  for (const home of homes)
    for (const suffix of ["", "-shell"]) {
      const dir = join(home, ".local", "state", "archil-mcp", `${disk.id}${suffix}`);
      if (existsSync(join(dir, "owner.json"))) owners.push(ownerIdOf(dir));
    }
  await teardown(archil, owners, disk);
});

/**
 * A fresh HOME and project directory; the user file goes in HOME/.config.
 *
 * @param label - Prefix that identifies the scenario in the temporary directory names
 * @returns Paths of the throwaway home and project directories, which teardown removes
 */
function workspace(label: string): { home: string; project: string } {
  const home = tempDir(`${label}-home`);
  const project = tempDir(`${label}-project`);
  homes.push(home);
  return { home, project };
}

interface Session {
  /** One tool call, with its structured result and whether it was an error. */
  call(name: string, args: Record<string, unknown>): Promise<Result>;
  /** Run a command to completion and return its output; the command must exit 0. */
  exec(command: string, args: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
}

/**
 * Start the MCP server in `project` and connect a client to it.
 *
 * @param project - Working directory, whose archil-mcp.json the server reads
 * @param env - The child's whole environment
 * @returns Tool calls, a run-to-completion helper and close
 */
async function connect(project: string, env: Record<string, string>): Promise<Session> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MAIN],
    cwd: project,
    env,
    stderr: "ignore",
  });
  const client = new Client({ name: "archil-mcp-live-config", version: "0.0.0" });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown>): Promise<Result> => {
    const response = await client.callTool({ name, arguments: args }, { timeout: 120_000 });
    return { ...(response.structuredContent ?? {}), isError: response.isError === true } as Result;
  };
  return {
    call,
    async exec(command, args) {
      let result = await call("exec_command", { command, ...args });
      let output = textOf(result);
      const deadline = Date.now() + 240_000;
      while (!(result.status === "exited" && result.hasMoreOutput === false)) {
        if (Date.now() > deadline) throw new Error(`exec_command did not finish: ${JSON.stringify(result)}`);
        result = await call("read_process", {
          executionId: result.executionId,
          cursor: result.nextCursor,
          waitSeconds: 20,
        });
        output += textOf(result);
      }
      expect(result).toMatchObject({ isError: false, exitCode: 0 });
      return output;
    },
    async close() {
      await client.close();
      await sleep(500);
    },
  };
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Child environment: the API key, an isolated HOME, and the region only when asked for.
 *
 * @param home - Throwaway HOME so no real user config file is found
 * @param withRegion - Whether to set ARCHIL_REGION; false forces the region to come from a file
 * @returns Minimal environment for a spawned archil-mcp process
 */
function childEnv(home: string, withRegion: boolean): Record<string, string> {
  const env: Record<string, string> = {
    ARCHIL_API_KEY: credentials.apiKey,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
  };
  if (withRegion) env.ARCHIL_REGION = credentials.region;
  return env;
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(args: string[], cwd: string, env: Record<string, string>, stdin = ""): Promise<Run> {
  const child = spawn(process.execPath, [MAIN, ...args], { cwd, env, stdio: "pipe" });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.stdin.end(stdin);
  return new Promise((resolve) => child.once("close", (code) => resolve({ code, stdout, stderr })));
}

describe("archil-mcp.json drives real runs", () => {
  it("a project file naming only the disk serves cp and shell", async () => {
    const { home, project } = workspace("project");
    writeJson(join(project, "archil-mcp.json"), { diskId: disk.id });
    writeFileSync(join(project, "hello.txt"), "from the project file\n");
    const env = childEnv(home, true);

    const upload = await run(["cp", "hello.txt", "archil:cfg/hello.txt"], project, env);
    expect(upload.stderr).toContain("copied 1 file");
    expect(upload.code).toBe(0);

    const shell = await run(["shell", "--command=cat cfg/hello.txt"], project, env);
    expect(shell.stdout).toBe("from the project file\n");
    expect(shell.code).toBe(0);
  });

  it("a user file supplies region and vcpuCount beneath the project's disk", async () => {
    const { home, project } = workspace("layers");
    writeJson(join(home, ".config", "archil-mcp.json"), { region: credentials.region, vcpuCount: 4 });
    writeJson(join(project, "archil-mcp.json"), { diskId: disk.id });
    const env = childEnv(home, false);

    const explained = await run(["config"], project, env);
    expect(explained.code).toBe(0);
    expect(explained.stdout).toMatch(/vcpuCount\s+4\s+\S*\.config\/archil-mcp\.json/u);

    const shell = await run(["shell", "--command=nproc"], project, env);
    expect(shell.code).toBe(0);
    expect(shell.stdout.trim()).toBe("4");
  });

  it("the MCP server started in a directory with a project file needs no disk flag", async () => {
    const { home, project } = workspace("server");
    writeJson(join(project, "archil-mcp.json"), { diskId: disk.id });
    let stderr = "";
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MAIN],
      cwd: project,
      env: childEnv(home, true),
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const client = new Client({ name: "archil-mcp-live-config", version: "0.0.0" });
    try {
      await client.connect(transport);
      const response = await client.callTool(
        { name: "exec_command", arguments: { command: "cat cfg/hello.txt" } },
        { timeout: 120_000 },
      );
      let result = { ...(response.structuredContent ?? {}), isError: response.isError === true } as Result;
      let output = textOf(result);
      const deadline = Date.now() + 120_000;
      // The default result is compact: the command is done once it has ended and its output is read.
      while (!(result.status === "exited" && result.hasMoreOutput === false)) {
        if (Date.now() > deadline) throw new Error(`exec_command did not finish: ${JSON.stringify(result)}`);
        const next = await client.callTool(
          {
            name: "read_process",
            arguments: { executionId: result.executionId, cursor: result.nextCursor, waitSeconds: 20 },
          },
          { timeout: 120_000 },
        );
        result = { ...(next.structuredContent ?? {}), isError: next.isError === true } as Result;
        output += textOf(result);
      }
      expect(result.isError, stderr).toBe(false);
      expect(output).toBe("from the project file\n");
    } finally {
      await client.close();
      await sleep(500);
    }
  });

  it("--config uses that file and ignores the discovered ones", async () => {
    const { home, project } = workspace("explicit");
    // Discovered files point at a disk that does not exist; using either would fail.
    writeJson(join(project, "archil-mcp.json"), { diskId: "dsk-doesnotexist" });
    writeJson(join(home, ".config", "archil-mcp.json"), { diskId: "dsk-doesnotexist" });
    const elsewhere = tempDir("explicit-file");
    writeJson(join(elsewhere, "settings.json"), { diskId: disk.id, region: credentials.region });
    const env = childEnv(home, false);

    const shell = await run(
      ["shell", `--config=${join(elsewhere, "settings.json")}`, "--command=cat cfg/hello.txt"],
      project,
      env,
    );
    expect(shell.stdout).toBe("from the project file\n");
    expect(shell.code).toBe(0);

    const upload = await run(
      ["cp", "--config", join(elsewhere, "settings.json"), "-", "archil:cfg/explicit.txt"],
      project,
      env,
      "x\n",
    );
    expect(upload.code).toBe(0);
  });

  it("the cp section's exclude patterns apply", async () => {
    const { home, project } = workspace("exclude");
    writeJson(join(project, "archil-mcp.json"), { diskId: disk.id, cp: { exclude: ["*.log"] } });
    mkdirSync(join(project, "tree"));
    writeFileSync(join(project, "tree", "keep.txt"), "keep\n");
    writeFileSync(join(project, "tree", "drop.log"), "drop\n");
    const env = childEnv(home, true);

    const upload = await run(["cp", "-r", "tree", "archil:cfg/"], project, env);
    expect(upload.code).toBe(0);
    expect(upload.stderr).toContain("copied 1 file");

    const shell = await run(["shell", "--command=ls cfg/tree"], project, env);
    expect(shell.stdout).toBe("keep.txt\n");
  });
  it("the env setting reaches serverless and dedicated commands beneath a call's own env", async () => {
    const { home, project } = workspace("env");
    writeJson(join(home, ".config", "archil-mcp.json"), { env: { GREETING: "user", ONLY_USER: "u $HOME" } });
    writeJson(join(project, "archil-mcp.json"), { diskId: disk.id, env: { GREETING: "project" } });
    const server = await connect(project, childEnv(home, true));
    const exec = (args: Record<string, unknown>): Promise<string> =>
      server.exec('printf "%s|%s\\n" "$GREETING" "$ONLY_USER"', args);
    try {
      // The project's GREETING replaces the user file's; the user file's other variable stays, unexpanded.
      expect(await exec({})).toBe("project|u $HOME\n");
      expect(await exec({ timeoutSeconds: 2400 })).toBe("project|u $HOME\n");
      expect(await exec({ env: { GREETING: "call" } })).toBe("call|u $HOME\n");
    } finally {
      await server.close();
    }
  });

  it("commandUser file-owner runs commands on both routes as the file owner", async () => {
    const { home, project } = workspace("command-user");
    writeJson(join(project, "archil-mcp.json"), {
      diskId: disk.id,
      fileUid: 1000,
      fileGid: 1001,
      commandUser: "file-owner",
    });
    const server = await connect(project, childEnv(home, true));
    // uid 1000 is the image's node account, so HOME and USER come from its passwd entry.
    const probe = (name: string): string =>
      [
        `printf '%s:%s %s %s\\n' "$(id -u)" "$(id -g)" "$HOME" "$USER"`,
        `: > /mnt/archil/owned/${name} && stat -c '%u:%g' /mnt/archil/owned/${name}`,
        `stat -c '%u:%g' /mnt/archil/.tools/npm /mnt/archil/.tools/cache/npm`,
        `if ( : > /mnt/archil/${name}-at-root ) 2>/dev/null; then echo root-dir-writable; else echo root-dir-denied; fi`,
      ].join("; ");
    try {
      // The file tools create owned/ with the same owner, so the account can write there.
      expect(await server.call("write_file", { path: "owned/seed.txt", content: "seed\n" })).toMatchObject({
        isError: false,
      });
      const expected = "1000:1001 /home/node node\n1000:1001\n1000:1001\n1000:1001\nroot-dir-denied\n";
      expect(await server.exec(probe("serverless"), {})).toBe(expected);
      expect(await server.exec(probe("dedicated"), { timeoutSeconds: 2400 })).toBe(expected);
      expect(await server.call("list_processes", { includeServerInfo: true })).toMatchObject({
        defaults: { user: "1000:1001" },
      });
    } finally {
      await server.close();
    }
  });

  it("the path setting puts a disk directory on PATH so its programs run by name", async () => {
    const { home, project } = workspace("path");
    writeJson(join(project, "archil-mcp.json"), { diskId: disk.id, path: ["$PATH", "/mnt/archil/cfg/bin"] });
    writeFileSync(join(project, "hello-archil"), "#!/bin/sh\necho hello from the disk bin\n", { mode: 0o755 });
    const env = childEnv(home, true);

    const upload = await run(["cp", "-p", "hello-archil", "archil:cfg/bin/"], project, env);
    expect(upload.code).toBe(0);

    const shell = await run(["shell", "--command=hello-archil && command -v npm"], project, env);
    expect(shell.stderr).toBe("");
    // The configured directory is searched, and "$PATH" kept the image's own programs.
    expect(shell.stdout).toMatch(/^hello from the disk bin\n\/\S+\/npm\n$/u);
    expect(shell.code).toBe(0);
  });
});

/**
 * Live gate for `.env.archil` / `.env` loading: a directory holding only
 * `archil-mcp.json` and `.env.archil` starts the MCP server, the shell and
 * `cp` with no flags and no ARCHIL_* variables; `.env` supplies settings that
 * `.env.archil` overrides; an explicit --config finds the env files beside it;
 * --no-env-file disables them; a world-writable env file is refused.
 *
 * Children get a throwaway HOME and working directory and an environment with
 * no ARCHIL_* variables, so only the files under test supply settings. The API
 * key is written into those files with mode 0600 and must never appear in any
 * output.
 *
 * @summary Live gate for .env.archil and .env loading by the server, shell and cp commands
 */

import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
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
const outputs: string[] = [];

beforeAll(async () => {
  credentials = loadCredentials();
  archil = archilClient(credentials);
  disk = await createDisk(archil, "envfile");
});

afterAll(async () => {
  // No output any child produced may contain the key.
  for (const output of outputs) expect(output).not.toContain(credentials.apiKey);
  const owners: string[] = [];
  for (const home of homes)
    for (const suffix of ["", "-shell"]) {
      const dir = join(home, ".local", "state", "archil-mcp", `${disk.id}${suffix}`);
      if (existsSync(join(dir, "owner.json"))) owners.push(ownerIdOf(dir));
    }
  await teardown(archil, owners, disk);
});

function workspace(label: string): { home: string; project: string } {
  const home = tempDir(`${label}-home`);
  const project = tempDir(`${label}-project`);
  homes.push(home);
  return { home, project };
}

/**
 * Write a private file (0600) so the permission checks stay quiet.
 *
 * @param path - File to create; missing parent directories are created
 * @param text - Complete file content
 */
function writePrivate(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function writeJson(path: string, value: unknown): void {
  writePrivate(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * No ARCHIL_* at all: only PATH and an isolated HOME.
 *
 * @param home - Directory used as HOME so no real user files are discovered
 * @returns Minimal environment for a child process
 */
function bareEnv(home: string): Record<string, string> {
  return { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home };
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
  return new Promise((resolve) =>
    child.once("close", (code) => {
      outputs.push(stdout, stderr);
      resolve({ code, stdout, stderr });
    }),
  );
}

async function execOverMcp(
  cwd: string,
  env: Record<string, string>,
  command: string,
): Promise<{ output: string; stderr: string }> {
  let stderr = "";
  const transport = new StdioClientTransport({ command: process.execPath, args: [MAIN], cwd, env, stderr: "pipe" });
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const client = new Client({ name: "archil-mcp-live-envfile", version: "0.0.0" });
  try {
    await client.connect(transport);
    const response = await client.callTool({ name: "exec_command", arguments: { command } }, { timeout: 120_000 });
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
    return { output, stderr };
  } finally {
    await client.close();
    await sleep(500);
    outputs.push(stderr);
  }
}

describe("env files supply secrets and settings", () => {
  it("archil-mcp.json plus .env.archil start the server, shell and cp with no other configuration", async () => {
    const { home, project } = workspace("zero");
    writeJson(join(project, "archil-mcp.json"), { diskId: disk.id, region: credentials.region });
    writePrivate(join(project, ".env.archil"), `ARCHIL_API_KEY=${credentials.apiKey}\n`);
    writeFileSync(join(project, "hello.txt"), "from env files\n");
    const env = bareEnv(home);
    const notice = `using ARCHIL_API_KEY from ${join(project, ".env.archil")}`;

    const upload = await run(["cp", "hello.txt", "archil:env/hello.txt"], project, env);
    expect(upload.code, upload.stderr).toBe(0);
    expect(upload.stderr).toContain(notice);

    const shell = await run(["shell", "--command=cat env/hello.txt"], project, env);
    expect(shell.code, shell.stderr).toBe(0);
    expect(shell.stdout).toBe("from env files\n");
    expect(shell.stderr).toContain(notice);

    const server = await execOverMcp(project, env, "cat env/hello.txt");
    expect(server.output).toBe("from env files\n");
    expect(server.stderr).toContain(notice);
  });

  it(".env supplies the key and machine size, and .env.archil overrides .env", async () => {
    const { home, project } = workspace("layers");
    writeJson(join(project, "archil-mcp.json"), { diskId: disk.id });
    writePrivate(
      join(project, ".env"),
      [
        "# shared with other tools",
        "OTHER_TOOL_TOKEN=unrelated",
        `export ARCHIL_API_KEY="${credentials.apiKey}"`,
        `ARCHIL_REGION=${credentials.region}`,
        "ARCHIL_MCP_VCPU_COUNT=2",
        "",
      ].join("\n"),
    );
    writePrivate(join(project, ".env.archil"), "ARCHIL_MCP_VCPU_COUNT=4\n");
    const env = bareEnv(home);

    const explained = await run(["config"], project, env);
    expect(explained.code, explained.stderr).toBe(0);
    expect(explained.stdout).toMatch(/vcpuCount\s+4\s+\S*\.env\.archil/u);
    expect(explained.stdout).toMatch(/ARCHIL_API_KEY\s+set\s+\S*\/\.env\b/u);

    const shell = await run(["shell", "--command=nproc"], project, env);
    expect(shell.code, shell.stderr).toBe(0);
    expect(shell.stdout.trim()).toBe("4");
  });

  it("--config from another directory finds the env files beside that file", async () => {
    const { home, project } = workspace("explicit");
    const settings = tempDir("explicit-settings");
    writeJson(join(settings, "archil-mcp.json"), { diskId: disk.id, region: credentials.region });
    writePrivate(join(settings, ".env.archil"), `ARCHIL_API_KEY=${credentials.apiKey}\n`);
    const env = bareEnv(home);

    const shell = await run(
      ["shell", `--config=${join(settings, "archil-mcp.json")}`, "--command=cat env/hello.txt"],
      project,
      env,
    );
    expect(shell.code, shell.stderr).toBe(0);
    expect(shell.stdout).toBe("from env files\n");
    expect(shell.stderr).toContain(`using ARCHIL_API_KEY from ${join(settings, ".env.archil")}`);
  });

  it("--no-env-file ignores the env files and reports the missing key", async () => {
    const { home, project } = workspace("disabled");
    writeJson(join(project, "archil-mcp.json"), { diskId: disk.id, region: credentials.region });
    writePrivate(join(project, ".env.archil"), `ARCHIL_API_KEY=${credentials.apiKey}\n`);
    const result = await run(["shell", "--no-env-file", "--command=pwd"], project, bareEnv(home));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("ARCHIL_API_KEY is required");
    expect(result.stdout).toBe("");
  });

  it("refuses a world-writable .env.archil before contacting Archil", async () => {
    const { home, project } = workspace("writable");
    writeJson(join(project, "archil-mcp.json"), { diskId: disk.id, region: credentials.region });
    const path = join(project, ".env.archil");
    writePrivate(path, `ARCHIL_API_KEY=${credentials.apiKey}\n`);
    chmodSync(path, 0o666);
    const started = Date.now();
    const result = await run(["shell", "--command=pwd"], project, bareEnv(home));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("writable by every user");
    expect(result.stdout).toBe("");
    // A configuration error exits before any network round trip.
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

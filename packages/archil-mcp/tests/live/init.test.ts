/**
 * Live gate for `archil-mcp init`: the wizard, driven in-process through a
 * scripted terminal with the real `disk` SDK and startup checks, rejects a bad
 * key, creates a disk from a blank disk ID after confirmation, writes
 * `./archil-mcp.json` and `./.env.archil`, and passes its own startup check.
 * A second run picks the created disk by ID and leaves the files as they are.
 * Then `archil-mcp config` and `cp` work from that directory with no flags or
 * ARCHIL_* variables. The created disk is deleted afterwards, and the key never
 * appears in any output.
 *
 * @summary Live gate for the init setup wizard creating a disk and writing working settings
 */

import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { Archil, Disk } from "disk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REGION_CONTROL_URLS, STORAGE_ONLY_REGIONS } from "../../src/config.js";
import { runInitCommand } from "../../src/init.js";
import { archilClient, type Credentials, loadCredentials, MAIN, PREFIX, teardown, tempDir } from "./harness.js";

let credentials: Credentials;
let archil: Archil;
let created: Disk | undefined;
const outputs: string[] = [];
const home = tempDir("init-home");
const project = tempDir("init-project");

beforeAll(() => {
  credentials = loadCredentials();
  archil = archilClient(credentials);
});

afterAll(async () => {
  for (const output of outputs) expect(output).not.toContain(credentials.apiKey);
  await teardown(archil, [], created);
});

/**
 * Run init in-process on a scripted terminal.
 *
 * @param lines - Answers, each followed by Enter
 * @returns Exit status and both output streams
 */
async function init(lines: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin });
  let stdout = "";
  let stderr = "";
  const sink = (append: (text: string) => void): Writable =>
    new Writable({
      write(chunk: Buffer, _encoding, callback) {
        append(chunk.toString("utf8"));
        callback();
      },
    });
  stdin.write(lines.map((line) => `${line}\r`).join(""));
  const code = await runInitCommand([], {
    stdin,
    stdout: Object.assign(
      sink((text) => {
        stdout += text;
      }),
      { isTTY: true, columns: 200 },
    ),
    stderr: sink((text) => {
      stderr += text;
    }),
    env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" },
    cwd: project,
  });
  outputs.push(stdout, stderr);
  return { code, stdout, stderr };
}

/**
 * Run the built CLI from the project directory with no ARCHIL_* variables.
 *
 * @param args - Arguments after the entry point
 * @returns Exit status and both output streams
 */
function cli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN, ...args], {
      cwd: project,
      env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      outputs.push(stdout, stderr);
      resolve({ code, stdout, stderr });
    });
  });
}

describe("archil-mcp init (live)", () => {
  it("creates a disk, writes the files and passes the startup check", async () => {
    const regions = Object.keys(REGION_CONTROL_URLS).filter((region) => !STORAGE_ONLY_REGIONS.has(region));
    const regionChoice = String(regions.indexOf(credentials.region) + 1);
    expect(regionChoice).not.toBe("0");
    const name = `${PREFIX}-init-${Date.now()}`;
    const result = await init([
      "key-not-a-real-key",
      regionChoice,
      credentials.apiKey,
      regionChoice,
      "",
      name,
      "y",
      // Optional settings: keep them unset.
      "",
      "",
      "y",
    ]);
    const createdId = /Created (\S+)\./u.exec(result.stdout)?.[1];
    if (createdId !== undefined) created = await archil.disks.get(createdId);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`rejected the API key in ${credentials.region}`);
    expect(created?.name).toBe(name);

    const envPath = join(project, ".env.archil");
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(envPath, "utf8")).toBe(`ARCHIL_API_KEY=${credentials.apiKey}\n`);
    expect(JSON.parse(readFileSync(join(project, "archil-mcp.json"), "utf8"))).toMatchObject({
      region: credentials.region,
      diskId: createdId,
    });
    expect(result.stdout).toContain(`archil-mcp is set up for disk ${name} (${createdId})`);
  });

  it("picks the disk by ID on a second run and changes nothing", async () => {
    expect(created).toBeDefined();
    const regions = Object.keys(REGION_CONTROL_URLS).filter((region) => !STORAGE_ONLY_REGIONS.has(region));
    const before = readFileSync(join(project, "archil-mcp.json"), "utf8");
    const result = await init([
      credentials.apiKey,
      String(regions.indexOf(credentials.region) + 1),
      "dsk-does-not-exist",
      created?.id ?? "",
      // Optional settings: keep them unchanged.
      "",
      "",
    ]);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("No disk dsk-does-not-exist was found");
    expect(result.stdout).toContain("already hold these settings");
    expect(readFileSync(join(project, "archil-mcp.json"), "utf8")).toBe(before);
  });

  it("leaves a directory the other commands use with no flags", async () => {
    const config = await cli(["config"]);
    expect(config.code).toBe(0);
    expect(config.stdout).toContain(join(project, ".env.archil"));
    const upload = await cli(["cp", "archil-mcp.json", "archil:init-check.json"]);
    expect(upload.code).toBe(0);
    const listed = await cli(["cp", "archil:init-check.json", "-"]);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout)).toMatchObject({ diskId: created?.id });
  });
});

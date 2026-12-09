/**
 * Live gate for `archil-mcp cp`: recursive uploads with excludes and empty
 * directories, permissions seen by commands, multipart round trips, stdin and
 * stdout streaming, no-clobber and replacement, remote symlinks, partial
 * failure status, files written by the MCP server and commands, and clean
 * interruption of uploads and downloads.
 *
 * @summary Live end-to-end gate for the archil-mcp cp command against a real disk
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { Archil, Disk } from "disk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  archilClient,
  type Credentials,
  createDisk,
  LiveServer,
  loadCredentials,
  MAIN,
  NEUTRAL_CWD,
  ownerIdOf,
  serverEnv,
  sleep,
  teardown,
  tempDir,
} from "./harness.js";

let credentials: Credentials;
let archil: Archil;
let disk: Disk;
const owners: string[] = [];
const stateDirs: string[] = [];

beforeAll(async () => {
  credentials = loadCredentials();
  archil = archilClient(credentials);
  disk = await createDisk(archil, "copy");
});

afterAll(async () => {
  for (const dir of stateDirs) if (existsSync(join(dir, "owner.json"))) owners.push(ownerIdOf(dir));
  await teardown(archil, owners, disk);
});

interface CopyRun {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

/**
 * Run `archil-mcp cp` in `cwd`; `interruptAfterMs` sends SIGINT once that long has passed.
 *
 * @param args - Operands and flags placed after `cp --disk-id=<id>`
 * @param cwd - Working directory of the child, which resolves relative local operands
 * @param options - Optional child input and interruption
 * @param options.stdin - Bytes written to the child's standard input before it is closed; closed empty when omitted
 * @param options.interruptAfterMs - Milliseconds after spawn at which SIGINT is sent; never interrupted when omitted
 * @returns Exit code (null when killed by a signal), raw stdout bytes and decoded stderr
 */
function runCp(
  args: string[],
  cwd: string,
  options: { stdin?: Buffer; interruptAfterMs?: number } = {},
): Promise<CopyRun> {
  const child = spawn(process.execPath, [MAIN, "cp", `--disk-id=${disk.id}`, ...args], {
    cwd,
    env: serverEnv(credentials),
    stdio: "pipe",
  });
  const stdout: Buffer[] = [];
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  if (options.stdin !== undefined) child.stdin.end(options.stdin);
  else child.stdin.end();
  const timer =
    options.interruptAfterMs === undefined
      ? undefined
      : setTimeout(() => child.kill("SIGINT"), options.interruptAfterMs);
  return new Promise((resolve) =>
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(stdout), stderr });
    }),
  );
}

/**
 * Run one command line on the disk through `archil-mcp shell --command`.
 *
 * @param command - Shell line executed remotely, with the disk mounted at /mnt/archil
 * @returns Exit code (null when killed by a signal) with decoded stdout and stderr
 */
function onDisk(command: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const stateDir = tempDir("copy-shell");
  stateDirs.push(stateDir);
  const child = spawn(
    process.execPath,
    [MAIN, "shell", `--disk-id=${disk.id}`, `--state-dir=${stateDir}`, `--command=${command}`],
    { cwd: NEUTRAL_CWD, env: serverEnv(credentials), stdio: "pipe" },
  );
  child.stdin.end();
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  return new Promise((resolve) => child.once("close", (code) => resolve({ code, stdout, stderr })));
}

function writeLargeFile(path: string, bytes: number): Buffer {
  const block = randomBytes(1024 * 1024);
  const fd = openSync(path, "w");
  for (let written = 0; written < bytes; written += block.byteLength)
    writeSync(fd, block, 0, Math.min(block.byteLength, bytes - written));
  closeSync(fd);
  return block;
}

function partFiles(directory: string): string[] {
  return readdirSync(directory, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".part"));
}

describe("archil-mcp cp (live)", () => {
  it("uploads a tree with excludes and empty directories that commands then see with the expected modes", async () => {
    const local = tempDir("copy-tree");
    mkdirSync(join(local, "src/sub/deep"), { recursive: true });
    mkdirSync(join(local, "src/empty"));
    mkdirSync(join(local, "src/node_modules/pkg"), { recursive: true });
    writeFileSync(join(local, "src/a.txt"), "alpha\n");
    writeFileSync(join(local, "src/run.sh"), "#!/bin/sh\necho ran\n");
    chmodSync(join(local, "src/run.sh"), 0o775);
    writeFileSync(join(local, "src/shared.txt"), "shared\n");
    chmodSync(join(local, "src/shared.txt"), 0o777);
    writeFileSync(join(local, "src/sub/deep/trace.log"), "log\n");
    writeFileSync(join(local, "src/sub/b.txt"), "beta\n");
    writeFileSync(join(local, "src/node_modules/pkg/index.js"), "x\n");

    const upload = await runCp(["-r", "--exclude=*.log", "--exclude=node_modules", "src", "archil:tree/"], local);
    expect(upload.stderr).toContain("copied 4 files");
    expect(upload.code).toBe(0);

    const preserved = await runCp(["-p", "src/shared.txt", "archil:tree/preserved.txt"], local);
    expect(preserved.code).toBe(0);

    const seen = await onDisk(
      "cd tree && find . | sort && stat -c '%a %n' src/run.sh src/shared.txt src/empty preserved.txt && cat src/sub/b.txt && sh src/run.sh",
    );
    expect(seen.code).toBe(0);
    expect(seen.stdout).toContain("./src/empty\n");
    expect(seen.stdout).toContain("./src/sub/b.txt\n");
    expect(seen.stdout).not.toContain("trace.log");
    expect(seen.stdout).not.toContain("node_modules");
    expect(seen.stdout).toContain("755 src/run.sh\n");
    expect(seen.stdout).toContain("755 src/shared.txt\n");
    expect(seen.stdout).toContain("755 src/empty\n");
    expect(seen.stdout).toContain("777 preserved.txt\n");
    expect(seen.stdout).toContain("beta\nran\n");
  });

  it("round-trips a multipart file byte for byte", async () => {
    const local = tempDir("copy-big");
    const size = 70 * 1024 * 1024 + 12_345;
    writeLargeFile(join(local, "big.bin"), size);
    const upload = await runCp(["big.bin", "archil:big/"], local);
    expect(upload.code).toBe(0);
    const remoteSize = await onDisk("stat -c %s big/big.bin");
    expect(remoteSize.stdout.trim()).toBe(String(size));

    mkdirSync(join(local, "back"));
    const download = await runCp(["archil:big/big.bin", "back/"], local);
    expect(download.code).toBe(0);
    expect(readFileSync(join(local, "back/big.bin")).equals(readFileSync(join(local, "big.bin")))).toBe(true);
    expect(partFiles(local)).toEqual([]);
  });

  it("streams an upload from stdin and a download to stdout", async () => {
    const local = tempDir("copy-stdio");
    const small = Buffer.from("from stdin\n");
    expect((await runCp(["-", "archil:stdio/small.txt"], local, { stdin: small })).code).toBe(0);
    const large = randomBytes(20 * 1024 * 1024 + 7);
    expect((await runCp(["-", "archil:stdio/large.bin"], local, { stdin: large })).code).toBe(0);

    const smallBack = await runCp(["-q", "archil:stdio/small.txt", "-"], local);
    expect(smallBack.code).toBe(0);
    expect(smallBack.stdout.equals(small)).toBe(true);
    const largeBack = await runCp(["-q", "archil:stdio/large.bin", "-"], local);
    expect(largeBack.code).toBe(0);
    expect(largeBack.stdout.equals(large)).toBe(true);
  });

  it("replaces by default and skips existing files with -n in both directions", async () => {
    const local = tempDir("copy-clobber");
    writeFileSync(join(local, "f.txt"), "one\n");
    expect((await runCp(["f.txt", "archil:clobber/f.txt"], local)).code).toBe(0);

    writeFileSync(join(local, "f.txt"), "two\n");
    const skipped = await runCp(["-n", "f.txt", "archil:clobber/f.txt"], local);
    expect(skipped.code).toBe(0);
    expect(skipped.stderr).toContain("skipped archil:clobber/f.txt: already exists.");
    expect((await runCp(["-q", "archil:clobber/f.txt", "-"], local)).stdout.toString()).toBe("one\n");

    expect((await runCp(["f.txt", "archil:clobber/f.txt"], local)).code).toBe(0);
    expect((await runCp(["-q", "archil:clobber/f.txt", "-"], local)).stdout.toString()).toBe("two\n");

    writeFileSync(join(local, "local.txt"), "keep\n");
    const keep = await runCp(["-n", "archil:clobber/f.txt", "local.txt"], local);
    expect(keep.code).toBe(0);
    expect(readFileSync(join(local, "local.txt"), "utf8")).toBe("keep\n");
    expect((await runCp(["archil:clobber/f.txt", "local.txt"], local)).code).toBe(0);
    expect(readFileSync(join(local, "local.txt"), "utf8")).toBe("two\n");
  });

  it("downloads files written by commands and the MCP server, skipping remote symlinks with a warning", async () => {
    const made = await onDisk(
      "mkdir -p mixed/dir && printf 'by command\\n' > mixed/dir/cmd.txt && ln -s dir/cmd.txt mixed/link",
    );
    expect(made.code).toBe(0);
    const stateDir = tempDir("copy-server");
    stateDirs.push(stateDir);
    const server = await LiveServer.start(credentials, disk.id, [], stateDir);
    try {
      const written = await server.call("write_file", { path: "mixed/tool.txt", content: "by write_file\n" });
      expect(written.isError).toBe(false);
    } finally {
      await server.close();
    }

    const local = tempDir("copy-mixed");
    const download = await runCp(["-r", "archil:mixed", "out"], local);
    expect(download.code).toBe(0);
    expect(download.stderr).toContain("skipped archil:mixed/link");
    expect(readFileSync(join(local, "out/dir/cmd.txt"), "utf8")).toBe("by command\n");
    expect(readFileSync(join(local, "out/tool.txt"), "utf8")).toBe("by write_file\n");
    expect(existsSync(join(local, "out/link"))).toBe(false);
  });

  it("exits 23 when some sources fail and others copy, and 1 when none copy", async () => {
    const local = tempDir("copy-partial");
    writeFileSync(join(local, "ok.txt"), "ok\n");
    const partial = await runCp(["missing.txt", "ok.txt", "archil:partial/"], local);
    expect(partial.code).toBe(23);
    expect(partial.stderr).toContain("missing.txt: does not exist.");
    expect((await runCp(["-q", "archil:partial/ok.txt", "-"], local)).stdout.toString()).toBe("ok\n");

    const none = await runCp(["missing.txt", "archil:partial/"], local);
    expect(none.code).toBe(1);
    const usage = await runCp(["a", "b"], local);
    expect(usage.code).toBe(2);
  });

  it("leaves nothing behind when an upload or a download is interrupted", async () => {
    const local = tempDir("copy-interrupt");
    writeLargeFile(join(local, "huge.bin"), 400 * 1024 * 1024);
    const upload = await runCp(["huge.bin", "archil:interrupt/huge.bin"], local, { interruptAfterMs: 2500 });
    expect(upload.code).toBe(130);
    expect(upload.stderr).toContain("interrupted");
    await sleep(1000);
    const absent = await runCp(["-q", "archil:interrupt/huge.bin", "-"], local);
    expect(absent.code).toBe(1);
    expect(absent.stderr).toContain("does not exist");

    const seed = await runCp(["-q", "-", "archil:interrupt/seed.bin"], local, { stdin: randomBytes(80 * 1024 * 1024) });
    expect(seed.code).toBe(0);
    mkdirSync(join(local, "down"));
    const download = await runCp(["archil:interrupt/seed.bin", "down/"], local, { interruptAfterMs: 1200 });
    expect([0, 130]).toContain(download.code);
    expect(partFiles(join(local, "down"))).toEqual([]);
    if (download.code === 130) expect(existsSync(join(local, "down/seed.bin"))).toBe(false);
  });
});

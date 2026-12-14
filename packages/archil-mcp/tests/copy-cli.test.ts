/**
 * Drives `runCopyCommand` end to end against a fake S3 object API with captured
 * streams, checking reporting, progress output and exit statuses.
 *
 * @summary Unit tests for the cp command's reporting and exit statuses
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import manifest from "../package.json" with { type: "json" };
import { type ArchilConnection, COPY_USAGE } from "../src/config.js";
import { INTERRUPTED_STATUS, PARTIAL_STATUS, runCopyCommand } from "../src/copy-cli.js";
import { ObjectClient } from "../src/object-client.js";
import { StartupError } from "../src/startup.js";
import { FakeS3 } from "./helpers/fake-s3.js";

let s3: FakeS3;
let cwd: string;
let connections: ArchilConnection[];

beforeEach(async () => {
  s3 = new FakeS3();
  await s3.start();
  cwd = mkdtempSync(join(tmpdir(), "archil-mcp-copy-cli-"));
  connections = [];
});
afterEach(async () => {
  await s3.stop();
  rmSync(cwd, { recursive: true, force: true });
});

interface Outcome {
  code: number;
  stdout: string;
  stderr: string;
}

function collect(stream: PassThrough): () => string {
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => chunks.push(chunk));
  return () => Buffer.concat(chunks).toString("utf8");
}

async function run(
  argv: string[],
  extra: {
    env?: Record<string, string>;
    open?: (connection: ArchilConnection) => Promise<ObjectClient>;
    onInterrupt?: (handler: () => void) => () => void;
  } = {},
): Promise<Outcome> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out = collect(stdout);
  const err = collect(stderr);
  const code = await runCopyCommand(argv, {
    stdin: new PassThrough().end(),
    stdout,
    stderr,
    env: { ARCHIL_API_KEY: "key-test", ARCHIL_DISK_ID: s3.diskId, ...extra.env },
    cwd,
    onInterrupt: extra.onInterrupt ?? (() => () => undefined),
    openObjects:
      extra.open ??
      (async (connection) => {
        connections.push(connection);
        return new ObjectClient({ baseUrl: s3.baseUrl, diskId: connection.diskId, apiKey: connection.apiKey });
      }),
  });
  return { code, stdout: out(), stderr: err() };
}

describe("runCopyCommand", () => {
  it("prints help and the version without contacting anything", async () => {
    expect(await run(["--help"], { env: {} })).toEqual({ code: 0, stdout: `${COPY_USAGE}\n`, stderr: "" });
    expect(await run(["--version"])).toEqual({ code: 0, stdout: `${manifest.version}\n`, stderr: "" });
    expect(connections).toEqual([]);
  });

  it("exits 2 for usage errors before contacting anything", async () => {
    expect(await run(["a", "b"])).toEqual({
      code: 2,
      stdout: "",
      stderr:
        'archil-mcp cp: one side must be on the disk: write disk paths as archil:PATH ("a" and "b" are both local).\n',
    });
    expect((await run(["-z", "a", "archil:b"])).stderr).toBe("archil-mcp cp: unknown option -z.\n");
    expect((await run(["a", "archil:b"], { env: { ARCHIL_API_KEY: "" } })).code).toBe(2);
    expect(connections).toEqual([]);
  });

  it("exits 1 when the disk cannot be reached", async () => {
    const outcome = await run(["a", "archil:b"], {
      open: async () => {
        throw new StartupError("disk dsk-test was not found in aws-us-east-1. Check the disk ID and region.");
      },
    });
    expect(outcome).toEqual({
      code: 1,
      stdout: "",
      stderr: "archil-mcp cp: disk dsk-test was not found in aws-us-east-1. Check the disk ID and region.\n",
    });
  });

  it("copies, prints a summary, and exits 0", async () => {
    writeFileSync(join(cwd, "a.txt"), "hello");
    const outcome = await run(["--disk-id", s3.diskId, "a.txt", "archil:d/"]);
    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toBe("");
    expect(outcome.stderr).toMatch(/^archil-mcp cp: copied 1 file \(5 B\) in \d+\.\d s\.\n$/u);
    expect(s3.objects.get("d/a.txt")?.body.toString()).toBe("hello");
    expect(connections[0]?.diskId).toBe(s3.diskId);
  });

  it("lists each file with --verbose and prints nothing with --quiet", async () => {
    writeFileSync(join(cwd, "a.txt"), "hello");
    const verbose = await run(["-v", "a.txt", "archil:a.txt"]);
    expect(verbose.stdout).toBe("a.txt -> archil:a.txt (5 B)\n");
    expect(await run(["-q", "archil:a.txt", "b.txt"])).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("hello");
  });

  it("keeps --verbose lines out of a file streamed to standard output", async () => {
    s3.put("a.txt", "hello\n");
    const outcome = await run(["-v", "archil:a.txt", "-"]);
    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toBe("hello\n");
    expect(outcome.stderr).toContain("archil:a.txt -> - (6 B)\n");
  });

  it("prints the plan for --dry-run and changes nothing", async () => {
    s3.put("a.txt", "hello");
    const outcome = await run(["--dry-run", "archil:a.txt", "b.txt"]);
    expect(outcome).toEqual({
      code: 0,
      stdout: "download archil:a.txt -> b.txt (5 B)\n",
      stderr: "archil-mcp cp: dry run: would copy 1 file (5 B).\n",
    });
    expect(existsSync(join(cwd, "b.txt"))).toBe(false);
  });

  it(`exits ${PARTIAL_STATUS} when some files fail and others copy, and 1 when nothing copies`, async () => {
    writeFileSync(join(cwd, "a.txt"), "a");
    const partial = await run(["missing", "a.txt", "archil:d/"]);
    expect(partial.code).toBe(PARTIAL_STATUS);
    expect(partial.stderr).toContain("archil-mcp cp: missing: does not exist.\n");
    expect(partial.stderr).toMatch(/copied 1 file \(1 B\) in \d+\.\d s; 1 failed\.\n$/u);
    const none = await run(["missing", "gone", "archil:d/"]);
    expect(none.code).toBe(1);
    expect(none.stderr).toMatch(/copied 0 files \(0 B\) in \d+\.\d s; 2 failed\.\n$/u);
  });

  it("exits 0 when files are only skipped, and reports the skips unless --quiet", async () => {
    writeFileSync(join(cwd, "a.txt"), "new");
    s3.put("a.txt", "old");
    const skipped = await run(["-n", "a.txt", "archil:a.txt"]);
    expect(skipped.code).toBe(0);
    expect(skipped.stderr).toContain("archil-mcp cp: skipped archil:a.txt: already exists.\n");
    expect(await run(["-nq", "a.txt", "archil:a.txt"])).toEqual({ code: 0, stdout: "", stderr: "" });
  });

  it(`exits ${INTERRUPTED_STATUS} when interrupted, leaving no partial download`, async () => {
    s3.put("slow", Buffer.alloc(1000));
    let interrupt: (() => void) | undefined;
    let removed = false;
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "GET" || recorded.query.has("list-type")) return false;
      response.writeHead(200, { "content-length": "1000", etag: '"etag-1000"' });
      response.write(Buffer.alloc(10), () => interrupt?.());
      return true;
    };
    const outcome = await run(["archil:slow", "slow"], {
      onInterrupt: (handler) => {
        interrupt = handler;
        return () => {
          removed = true;
        };
      },
    });
    expect(outcome.code).toBe(INTERRUPTED_STATUS);
    expect(outcome.stderr).toMatch(/; interrupted\.\n$/u);
    expect(removed).toBe(true);
    expect(existsSync(join(cwd, "slow"))).toBe(false);
  });
});

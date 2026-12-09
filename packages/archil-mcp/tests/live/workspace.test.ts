/**
 * Live gates: shared mount and cross-route visibility (2), native file
 * behaviour (7) and output pressure (8).
 *
 * @summary Live suite for shared-mount visibility, file tools and output pressure
 */

import { createHash, randomBytes } from "node:crypto";
import type { Archil, Disk } from "disk";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
  archilClient,
  type Credentials,
  createDisk,
  errorCode,
  LiveServer,
  loadCredentials,
  type Result,
  teardown,
  textOf,
} from "./harness.js";

let credentials: Credentials;
let archil: Archil;
let disk: Disk;
let server: LiveServer;
const owners: string[] = [];

beforeAll(async () => {
  credentials = loadCredentials();
  archil = archilClient(credentials);
  disk = await createDisk(archil, "workspace");
  server = await LiveServer.start(credentials, disk.id);
  owners.push(server.ownerId);
});

afterAll(async () => {
  await server?.close();
  await teardown(archil, owners, disk);
});

async function run(command: string, extra: Record<string, unknown> = {}): Promise<{ last: Result; output: string }> {
  const result = await server.complete(await server.call("exec_command", { command, ...extra }), 600_000);
  if (result.last.exitCode !== 0)
    throw new Error(`command failed (${String(result.last.exitCode)}): ${command}\n${result.output}`);
  return result;
}

const serverless = (command: string) => run(command);
const dedicated = (command: string) => run(command, { cancellable: true });

async function names(path: string): Promise<string[]> {
  const listing = await server.call("list_files", { path });
  if (listing.isError) throw new Error(`list_files ${path}: ${JSON.stringify(listing.error)}`);
  return (listing.entries as { path: string }[]).map((entry) =>
    entry.path.slice(path.length + "/mnt/archil/".length + 1),
  );
}

describe.concurrent("gate 2: shared mount and cross-route visibility", () => {
  it("both routes start in /mnt/archil on the configured disk", async ({ expect }) => {
    const [short, long] = await Promise.all([
      serverless("pwd; mount | grep -c ' /mnt/archil type fuse.archil'"),
      dedicated("pwd; mount | grep -c ' /mnt/archil type fuse.archil'"),
    ]);
    expect(short.output).toBe("/mnt/archil\n1\n");
    expect(long.output).toBe("/mnt/archil\n1\n");
  });

  it("serverless mutations are immediately visible to dedicated executions and native tools", async ({ expect }) => {
    await serverless("mkdir -p xs && printf v1 > xs/f.txt");
    expect((await server.call("read_file", { path: "xs/f.txt" })).content).toBe("v1");
    expect((await dedicated("cat xs/f.txt")).output).toBe("v1");

    await serverless("printf v2 > xs/f.txt");
    expect((await server.call("read_file", { path: "xs/f.txt" })).content).toBe("v2");
    expect((await dedicated("cat xs/f.txt")).output).toBe("v2");

    await serverless("mv xs/f.txt xs/g.txt");
    expect(errorCode(await server.call("stat_file", { path: "xs/f.txt" }))).toBe("NOT_FOUND");
    expect((await server.call("read_file", { path: "xs/g.txt" })).content).toBe("v2");
    expect(await names("xs")).toEqual(["g.txt"]);
    expect((await dedicated("ls -A xs")).output).toBe("g.txt\n");

    await serverless("rm xs/g.txt");
    expect(await names("xs")).toEqual([]);
    expect((await dedicated("ls -A xs | wc -l")).output.trim()).toBe("0");
  });

  it("dedicated mutations are immediately visible to serverless executions and native tools", async ({ expect }) => {
    await dedicated("mkdir -p xd && printf v1 > xd/f.txt");
    expect((await server.call("read_file", { path: "xd/f.txt" })).content).toBe("v1");
    expect((await serverless("cat xd/f.txt")).output).toBe("v1");

    await dedicated("printf v2 > xd/f.txt");
    expect((await server.call("read_file", { path: "xd/f.txt" })).content).toBe("v2");
    expect((await serverless("cat xd/f.txt")).output).toBe("v2");

    await dedicated("mv xd/f.txt xd/g.txt");
    expect(errorCode(await server.call("read_file", { path: "xd/f.txt" }))).toBe("NOT_FOUND");
    expect(await names("xd")).toEqual(["g.txt"]);
    expect((await serverless("ls -A xd")).output).toBe("g.txt\n");

    await dedicated("rm xd/g.txt");
    expect(await names("xd")).toEqual([]);
    expect((await serverless("ls -A xd | wc -l")).output.trim()).toBe("0");
  });

  it("native writes are immediately visible to both routes", async ({ expect }) => {
    await server.call("write_file", { path: "xn/f.txt", content: "v1" });
    expect((await serverless("cat xn/f.txt")).output).toBe("v1");
    expect((await dedicated("cat xn/f.txt")).output).toBe("v1");
    await server.call("write_file", { path: "xn/f.txt", content: "v2" });
    expect((await serverless("cat xn/f.txt")).output).toBe("v2");
    expect((await dedicated("cat xn/f.txt")).output).toBe("v2");
  });

  it("a fresh execution lists directories correctly after native tools touch them (earlier stale-listing anomaly)", async ({
    expect,
  }) => {
    await serverless(
      "mkdir -p anom/emptydir anom/sub/inner && printf hi > anom/sub/a.txt && printf bin > anom/sub/inner/b.bin && " +
        "ln -s sub/a.txt anom/link && ln -s /etc/passwd anom/abslink && mkfifo anom/fifo && touch anom/.hidden",
    );
    expect((await server.call("read_file", { path: "anom/sub/a.txt" })).content).toBe("hi");
    expect((await server.call("stat_file", { path: "anom/sub" })).kind).toBe("directory");
    expect(await names("anom/sub")).toEqual(expect.arrayContaining(["a.txt", "inner"]));
    expect(errorCode(await server.call("read_file", { path: "anom/link" }))).toBe("UNSUPPORTED_FILE_TYPE");
    expect(
      (await server.call("write_file", { path: "anom/newdir/deep/file.txt", content: "x", mode: 493 })).isError,
    ).toBe(false);
    expect((await server.call("write_file", { path: "anom/sub/c.txt", content: "new" })).isError).toBe(false);
    expect(errorCode(await server.call("write_file", { path: "anom/sub", content: "x" }))).toBe("IS_DIRECTORY");
    expect((await server.call("write_file", { path: "anom/with space/é.txt", content: "u" })).isError).toBe(false);
    // The original sequence also sent a provider-rejected PUT under the root .archil namespace.
    const rejected = await fetch(`https://s3.${regionHost(credentials.region)}/${disk.id}/.archil/evil`, {
      method: "PUT",
      body: "x",
      headers: { authorization: `Bearer ${credentials.apiKey}` },
    });
    expect(rejected.status).toBe(400);
    await rejected.body?.cancel();

    const listing =
      "ls -A anom/sub; echo --; ls -A anom/sub/inner; echo --; ls -A anom/newdir/deep; echo --; ls -A 'anom/with space'; echo --; stat -c %a anom/newdir/deep/file.txt; cat anom/sub/c.txt";
    const expected = "a.txt\nc.txt\ninner\n--\nb.bin\n--\nfile.txt\n--\né.txt\n--\n755\nnew";
    expect((await serverless(listing)).output).toBe(expected);
    expect((await dedicated(listing)).output).toBe(expected);
  });
});

function regionHost(region: string): string {
  const [cloud, ...rest] = region.split("-");
  const name = rest.join("-");
  return cloud === "gcp" ? `blue.${name}.gcp.prod.archil.com` : `green.${name}.${cloud}.prod.archil.com`;
}

describe.concurrent("gate 7: native file behaviour", () => {
  beforeAll(async () => {
    await serverless(
      "mkdir -p nf/empty nf/page && ln -s ../x nf/link && mkfifo nf/fifo && " +
        "for i in 1 2 3 4 5; do echo $i > nf/page/f$i; done && " +
        "head -c 1048576 /dev/urandom > nf/exact.bin && head -c 1048577 /dev/zero > nf/over.bin",
    );
  });

  it("refuses symlinks and special files instead of inventing content", async ({ expect }) => {
    for (const path of ["nf/link", "nf/fifo"]) {
      expect(errorCode(await server.call("read_file", { path }))).toBe("UNSUPPORTED_FILE_TYPE");
      expect(errorCode(await server.call("stat_file", { path }))).toBe("UNSUPPORTED_FILE_TYPE");
    }
  });

  it("lists an empty directory as empty and a missing one as not found", async ({ expect }) => {
    const empty = await server.call("list_files", { path: "nf/empty" });
    expect(empty).toMatchObject({ isError: false, entries: [], continuationToken: null });
    expect(errorCode(await server.call("list_files", { path: "nf/missing" }))).toBe("NOT_FOUND");
    expect(errorCode(await server.call("stat_file", { path: "nf/missing" }))).toBe("NOT_FOUND");
    expect((await server.call("stat_file", { path: "nf/empty" })).kind).toBe("directory");
  });

  it("reads exactly 1 MiB and refuses one byte more without partial content", async ({ expect }) => {
    const exact = await server.call("read_file", { path: "nf/exact.bin", encoding: "base64" });
    expect(exact.sizeBytes).toBe(1_048_576);
    const local = createHash("sha256")
      .update(Buffer.from(String(exact.content), "base64"))
      .digest("hex");
    const guest = (await serverless("sha256sum nf/exact.bin | cut -d' ' -f1")).output.trim();
    expect(local).toBe(guest);
    const over = await server.call("read_file", { path: "nf/over.bin", encoding: "base64" });
    expect(errorCode(over)).toBe("FILE_TOO_LARGE");
    expect(over.content).toBeUndefined();
  });

  it("writes exactly 1 MiB and refuses one byte more", async ({ expect }) => {
    const bytes = randomBytes(1_048_576);
    const written = await server.call("write_file", {
      path: "nf/written.bin",
      content: bytes.toString("base64"),
      encoding: "base64",
    });
    expect(written).toMatchObject({ isError: false, sizeBytes: 1_048_576 });
    const guest = (await serverless("sha256sum nf/written.bin | cut -d' ' -f1")).output.trim();
    expect(guest).toBe(createHash("sha256").update(bytes).digest("hex"));
    const over = await server.call("write_file", { path: "nf/over-write.txt", content: "a".repeat(1_048_577) });
    expect(errorCode(over)).toBe("FILE_TOO_LARGE");
    expect(errorCode(await server.call("stat_file", { path: "nf/over-write.txt" }))).toBe("NOT_FOUND");
  });

  it("round-trips binary content as base64 and applies permission bits", async ({ expect }) => {
    const bytes = randomBytes(300);
    await server.call("write_file", { path: "nf/bin.dat", content: bytes.toString("base64"), encoding: "base64" });
    const read = await server.call("read_file", { path: "nf/bin.dat", encoding: "base64" });
    expect(read.content).toBe(bytes.toString("base64"));
    expect(errorCode(await server.call("read_file", { path: "nf/bin.dat" }))).toBe(
      bytes.toString("utf8").includes("�") ? "INVALID_ENCODING" : undefined,
    );
    await server.call("write_file", { path: "nf/run.sh", content: "#!/bin/sh\necho ran\n", mode: 493 });
    await server.call("write_file", { path: "nf/plain.txt", content: "plain" });
    expect((await serverless("stat -c %a nf/run.sh nf/plain.txt; ./nf/run.sh")).output).toBe("755\n644\nran\n");
  });

  it("paginates a listing without losing or repeating entries", async ({ expect }) => {
    const seen: string[] = [];
    const sizes: number[] = [];
    let token: unknown;
    do {
      const page = await server.call("list_files", {
        path: "nf/page",
        limit: 2,
        ...(typeof token === "string" ? { continuationToken: token } : {}),
      });
      expect(page.isError).toBe(false);
      const entries = page.entries as { path: string }[];
      sizes.push(entries.length);
      seen.push(...entries.map((entry) => entry.path));
      token = page.continuationToken;
    } while (typeof token === "string");
    expect(sizes).toEqual([2, 2, 1]);
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5].map((index) => `/mnt/archil/nf/page/f${index}`));
  });

  it("returns resumable zero-match glob pages once the scan limit is reached", async ({ expect }) => {
    await run("mkdir -p nf/many && cd nf/many && seq -f 'n%05g' 1 10500 | xargs touch && ls | wc -l", {
      timeoutSeconds: 300,
    });
    const first = await server.call("glob", { pattern: "**/*.nomatch", directory: "nf/many", limit: 10 });
    expect(first).toMatchObject({ isError: false, paths: [], scanLimitReached: true, scannedEntries: 10_000 });
    expect(typeof first.continuationToken).toBe("string");
    const second = await server.call("glob", {
      pattern: "**/*.nomatch",
      directory: "nf/many",
      limit: 10,
      continuationToken: first.continuationToken,
    });
    expect(second).toMatchObject({ isError: false, paths: [], scanLimitReached: false, continuationToken: null });
    expect(Number(second.scannedEntries)).toBeGreaterThanOrEqual(500);
    const matched = await server.call("glob", { pattern: "f[1-3]", directory: "nf/page" });
    expect(matched.paths).toEqual(["/mnt/archil/nf/page/f1", "/mnt/archil/nf/page/f2", "/mnt/archil/nf/page/f3"]);
  });

  it("rejects reserved and outside paths without a request", async ({ expect }) => {
    expect(errorCode(await server.call("write_file", { path: ".archil/x", content: "x" }))).toBe("RESERVED_PATH");
    expect(errorCode(await server.call("read_file", { path: "/etc/passwd" }))).toBe("UNSUPPORTED_PATH");
    expect(errorCode(await server.call("glob", { pattern: "/etc/*.conf" }))).toBe("UNSUPPORTED_PATH");
    expect(errorCode(await server.call("read_file", { path: "../escape" }))).toBe("UNSUPPORTED_PATH");
  });
});

describe("gate 8: output pressure", () => {
  it("pages ~5 MB of multi-byte output byte-exactly without splitting characters", async ({ expect }) => {
    const lines = 150_000;
    const generator = `for i in $(seq 1 ${lines}); do printf 'line %06d héllo € 𝄞 中文\\n' "$i"; done`;
    let expected = "";
    for (let index = 1; index <= lines; index++) expected += `line ${String(index).padStart(6, "0")} héllo € 𝄞 中文\n`;
    const expectedBytes = Buffer.byteLength(expected, "utf8");
    expect(expectedBytes).toBeGreaterThan(5_000_000);

    const started = await server.call("exec_command", { command: generator, maxOutputBytes: 4 });
    const { last } = await server.until(started, (result) => result.completionConfirmed === true, 300_000);
    expect(last.exitCode).toBe(0);

    let collected = "";
    let cursor: unknown;
    let pages = 0;
    for (;;) {
      const page = await server.call("read_process", {
        executionId: started.executionId,
        maxOutputBytes: 65_536,
        waitSeconds: 0,
        ...(typeof cursor === "string" ? { cursor } : {}),
      });
      expect(page.isError).toBe(false);
      expect(Number(page.outputBytes)).toBeLessThanOrEqual(65_536);
      const text = textOf(page);
      expect(text.includes("�")).toBe(false);
      collected += text;
      pages++;
      cursor = page.nextCursor;
      if (page.hasMoreOutput !== true) {
        expect(page.observationComplete).toBe(true);
        expect(page.outputLoss).toBeNull();
        expect(page.invalidUtf8Observed).toBe(false);
        break;
      }
    }
    expect(pages).toBeGreaterThanOrEqual(Math.ceil(expectedBytes / 65_536));
    expect(Buffer.byteLength(collected, "utf8")).toBe(expectedBytes);
    expect(collected === expected).toBe(true);
    const guest = (await serverless(`(${generator}) | sha256sum | cut -d' ' -f1`)).output.trim();
    expect(createHash("sha256").update(collected, "utf8").digest("hex")).toBe(guest);
  });
});

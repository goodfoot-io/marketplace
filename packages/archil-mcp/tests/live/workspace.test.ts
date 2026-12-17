/**
 * Live gates: shared mount and cross-route visibility (2), native file
 * behaviour (7), output pressure (8), file-tool pages, edits, exclusions and
 * consistency with running commands (9), and the configured file owner (10).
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
const dedicated = (command: string) => run(command, { timeoutSeconds: 2400 });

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
      expect(await server.call("stat_file", { path })).toMatchObject({
        isError: false,
        kind: "special",
        sizeBytes: null,
        etag: null,
      });
    }
  });

  it("lists an empty directory as empty and a missing one as not found", async ({ expect }) => {
    const empty = await server.call("list_files", { path: "nf/empty" });
    expect(empty).toMatchObject({ isError: false, entries: [] });
    expect(empty).not.toHaveProperty("continuationToken");
    expect(errorCode(await server.call("list_files", { path: "nf/missing" }))).toBe("NOT_FOUND");
    expect(errorCode(await server.call("stat_file", { path: "nf/missing" }))).toBe("NOT_FOUND");
    expect((await server.call("stat_file", { path: "nf/empty" })).kind).toBe("directory");
  });

  it("reads exactly 1 MiB and refuses one byte more without partial content", async ({ expect }) => {
    const first = await server.call("read_file", { path: "nf/exact.bin", encoding: "base64" });
    expect(first).toMatchObject({ isError: false, sizeBytes: 1_048_576, truncated: true });
    expect(typeof first.continuationToken).toBe("string");
    const chunks = [String(first.content).trim()];
    let token = first.continuationToken;
    while (typeof token === "string") {
      const page = await server.call("read_file", {
        path: "nf/exact.bin",
        encoding: "base64",
        continuationToken: token,
      });
      expect(page.isError).toBe(false);
      chunks.push(String(page.content).trim());
      token = page.continuationToken;
    }
    expect(chunks.length).toBeGreaterThan(1);
    const encoded = chunks.join("");
    const bytes = Buffer.from(encoded, "base64");
    expect(bytes.length).toBe(1_048_576);
    expect(bytes.toString("base64")).toBe(encoded);
    const local = createHash("sha256").update(bytes).digest("hex");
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
    expect(second).toMatchObject({ isError: false, paths: [], scanLimitReached: false });
    expect(second).not.toHaveProperty("continuationToken");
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
        verbose: false,
        ...(typeof cursor === "string" ? { cursor } : { from: "start" }),
      });
      expect(page.isError).toBe(false);
      const text = textOf(page);
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(65_536);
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

describe.concurrent("gate 9: file tool pages, edits, exclusions and consistency", () => {
  it("sees every file a finished command wrote, immediately, through read, stat and glob", async ({ expect }) => {
    const count = 25;
    const { last } = await run(
      `mkdir -p cons/deep && for i in $(seq 1 ${count}); do printf 'v%s\\n' "$i" > cons/f$i.txt; done && printf deep > cons/deep/d.txt`,
    );
    // The command's result has confirmed its writes durable; nothing waits between it and the reads.
    expect(last.durability).toMatchObject({ status: "confirmed" });
    const indexes = Array.from({ length: count }, (_, index) => index + 1);
    const [reads, stats, matched, listed] = await Promise.all([
      Promise.all(indexes.map((index) => server.call("read_file", { path: `cons/f${index}.txt` }))),
      Promise.all(indexes.map((index) => server.call("stat_file", { path: `cons/f${index}.txt` }))),
      server.call("glob", { pattern: "**/*.txt", directory: "cons" }),
      server.call("list_files", { path: "cons", recursive: true }),
    ]);
    expect(reads.map((read) => read.content)).toEqual(indexes.map((index) => `v${index}\n`));
    expect(stats.map((stat) => [stat.kind, stat.sizeBytes])).toEqual(
      indexes.map((index) => ["file", Buffer.byteLength(`v${index}\n`)]),
    );
    expect((matched.paths as string[]).length).toBe(count + 1);
    expect((listed.entries as unknown[]).length).toBe(count + 1);
  });

  it("replaces a file a running command holds open for writing; the command's later writes do not reach it", async ({
    expect,
  }) => {
    await run("mkdir -p held && printf 'line0\\n' > held/edit.txt");
    const started = await server.call("exec_command", {
      command:
        "exec 3>>held/write.txt 4>>held/edit.txt; i=1; while [ $i -le 15 ]; do " +
        "echo line$i >&3; echo line$i >&4; i=$((i+1)); sleep 1; done; echo finished",
      timeoutSeconds: 120,
    });
    expect(started.isError).toBe(false);
    // Let the command write a few lines first.
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const written = await server.call("write_file", { path: "held/write.txt", content: "replaced\n" });
    const edited = await server.call("edit_file", {
      path: "held/edit.txt",
      edits: [{ oldText: "line0\n", newText: "edited\n" }],
    });
    // Archil documents a 409 for a conflicting write delegation, which would be DELEGATION_CONFLICT.
    // It has answered with success here: the object write replaces the file under the running command.
    for (const result of [written, edited])
      if (result.isError) expect(errorCode(result), JSON.stringify(result)).toBe("DELEGATION_CONFLICT");
    const { last, output } = await server.complete(started, 300_000);
    expect(last.status).toBe("exited");
    expect(output).toContain("finished");
    // The command's writes after the replacement go to the file it had open, which is no longer
    // at that path (they are lost, or fail with an I/O error): the replacement stays as written.
    if (!written.isError)
      expect((await server.call("read_file", { path: "held/write.txt" })).content).toBe("replaced\n");
    if (!edited.isError) {
      const content = String((await server.call("read_file", { path: "held/edit.txt" })).content);
      expect(content.startsWith("edited\n")).toBe(true);
      expect(content).not.toContain("line15");
    }
  });

  it("edits exactly, refuses stale ETags, and writes the requested mode", async ({ expect }) => {
    await server.call("write_file", { path: "ed/run.sh", content: "#!/bin/sh\necho one\n", mode: 493 });
    await server.call("write_file", { path: "ed/crlf.txt", content: "a\r\nb\r\n" });
    const read = await server.call("read_file", { path: "ed/run.sh" });
    const edited = await server.call("edit_file", {
      path: "ed/run.sh",
      edits: [{ oldText: "echo one", newText: "echo two" }],
      expectedEtag: read.etag,
      mode: 493,
    });
    expect(edited).toMatchObject({ isError: false, replacements: 1, changedLines: [[2, 2]] });
    expect(
      errorCode(
        await server.call("edit_file", {
          path: "ed/run.sh",
          edits: [{ oldText: "echo two", newText: "echo three" }],
          expectedEtag: read.etag,
        }),
      ),
    ).toBe("FILE_CHANGED");
    expect(
      errorCode(await server.call("edit_file", { path: "ed/crlf.txt", edits: [{ oldText: "a\nb", newText: "x" }] })),
    ).toBe("EDIT_NO_MATCH");
    await server.call("edit_file", { path: "ed/crlf.txt", edits: [{ oldText: "b\r\n", newText: "c\r\n" }] });
    // The object API cannot report the old permissions. Without mode, a script (its text begins
    // with #!) is written 0755 and anything else 0644, whatever the file had before.
    await server.call("write_file", { path: "ed/plain.sh", content: "#!/bin/sh\necho p\n", mode: 448 });
    await server.call("edit_file", { path: "ed/plain.sh", edits: [{ oldText: "echo p", newText: "echo q" }] });
    await server.call("write_file", { path: "ed/tool.txt", content: "p\n", mode: 493 });
    await server.call("edit_file", { path: "ed/tool.txt", edits: [{ oldText: "p", newText: "q" }] });
    expect(
      (await serverless("./ed/run.sh; stat -c %a ed/run.sh ed/plain.sh ed/tool.txt; od -c ed/crlf.txt | head -1"))
        .output,
    ).toBe("two\n755\n755\n644\n0000000   a  \\r  \\n   c  \\r  \\n\n");
  });

  it("reports that the object API refuses If-Match on PUT, which is why edits are not atomic", async ({ expect }) => {
    const response = await fetch(`https://s3.${regionHost(credentials.region)}/${disk.id}/ed/if-match.txt`, {
      method: "PUT",
      body: "x",
      headers: { authorization: `Bearer ${credentials.apiKey}`, "if-match": '"0"' },
    });
    expect(response.status).toBe(501);
    await response.body?.cancel();
  });

  it("pages lines of small and large files", async ({ expect }) => {
    await run("mkdir -p pages && seq 1 3000 > pages/n.txt && seq 1 400000 > pages/big.txt");
    const first = await server.call("read_file", { path: "pages/n.txt" });
    expect(first).toMatchObject({ isError: false, startLine: 1, endLine: 2000, totalLines: 3000, truncated: true });
    expect(first.nextOffset).toBe(2001);
    const tail = await server.call("read_file", { path: "pages/n.txt", offset: 2999, lineNumbers: true });
    expect(tail).toMatchObject({ content: "2999\t2999\n3000\t3000\n", truncated: false });
    expect(tail).not.toHaveProperty("nextOffset");
    const big = await server.call("read_file", { path: "pages/big.txt", offset: 200000, limit: 2 });
    expect(big).toMatchObject({ isError: false, content: "200000\n200001\n", totalLines: null, truncated: true });
  });

  it("skips excluded directories and says so", async ({ expect }) => {
    await run(
      "mkdir -p ex/src ex/node_modules/dep ex/.git && touch ex/src/a.js ex/zz.js ex/.git/HEAD && " +
        "cd ex/node_modules/dep && seq -f 'm%05g.js' 1 3000 | xargs touch",
    );
    const matched = await server.call("glob", { pattern: "**/*.js", directory: "ex" });
    expect(matched).toMatchObject({
      isError: false,
      paths: ["/mnt/archil/ex/src/a.js", "/mnt/archil/ex/zz.js"],
      excluded: { count: 2, directories: ["/mnt/archil/ex/.git", "/mnt/archil/ex/node_modules"] },
    });
    expect(matched).not.toHaveProperty("continuationToken");
    // The excluded subtree is never scanned.
    expect(Number(matched.scannedEntries)).toBeLessThan(50);
    const listed = await server.call("list_files", { path: "ex", recursive: true });
    expect((listed.entries as { path: string }[]).map((entry) => entry.path)).toEqual([
      "/mnt/archil/ex/src/a.js",
      "/mnt/archil/ex/zz.js",
    ]);
    const everything = await server.call("glob", { pattern: "**/*.js", directory: "ex", exclude: [] });
    // Every match is an empty file, so the page ends after the 64 HEADs that tell an empty file from a link.
    expect((everything.paths as string[]).length).toBe(64);
    expect(typeof everything.continuationToken).toBe("string");
    expect(everything).not.toHaveProperty("excluded");
  });
});

describe("gate 10: file owner", () => {
  it("gives files written with --file-uid and --file-gid that owner, seen from a command", async ({ expect }) => {
    const owned = await LiveServer.start(credentials, disk.id, ["--file-uid=1000", "--file-gid=1001"]);
    owners.push(owned.ownerId);
    try {
      const written = await owned.call("write_file", { path: "owner/new/a.txt", content: "one\n" });
      expect(written.isError).toBe(false);
      const edited = await owned.call("edit_file", {
        path: "owner/new/a.txt",
        edits: [{ oldText: "one", newText: "two" }],
      });
      expect(edited.isError).toBe(false);
      const plain = await server.call("write_file", { path: "owner/plain.txt", content: "x\n" });
      expect(plain.isError).toBe(false);
      // The parent directories the first write created take its owner; a server without the setting writes as root.
      const { output } = await serverless("stat -c '%u:%g %a %n' owner/new owner/new/a.txt owner/plain.txt");
      expect(output).toBe("1000:1001 755 owner/new\n1000:1001 644 owner/new/a.txt\n0:0 644 owner/plain.txt\n");
    } finally {
      await owned.close();
    }
  });
});

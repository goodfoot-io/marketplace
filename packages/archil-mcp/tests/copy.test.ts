/**
 * Exercises operand parsing, copy planning, uploads (single PUT and multipart), resumable downloads and byte formatting against a fake S3 and temporary local directories.
 *
 * @summary Unit tests for the cp command's parsing, planning, upload and download behaviour
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, type CopyOptions } from "../src/config.js";
import { Copier, type CopyReporter, type CopyTuning, formatBytes, parseOperand, planCopy } from "../src/copy.js";
import { ObjectClient } from "../src/object-client.js";
import { FakeS3 } from "./helpers/fake-s3.js";

const MIB = 1024 * 1024;

let s3: FakeS3;
let objects: ObjectClient;
let cwd: string;

beforeEach(async () => {
  s3 = new FakeS3();
  await s3.start();
  objects = new ObjectClient({ baseUrl: s3.baseUrl, diskId: s3.diskId, apiKey: "key-test" });
  cwd = mkdtempSync(join(tmpdir(), "archil-mcp-copy-"));
});
afterEach(async () => {
  await s3.stop();
  rmSync(cwd, { recursive: true, force: true });
});

function options(overrides: Partial<CopyOptions> = {}): CopyOptions {
  return {
    recursive: false,
    preserve: false,
    noClobber: false,
    dereference: false,
    dryRun: false,
    quiet: false,
    verbose: false,
    parallel: 4,
    excludes: [],
    ...overrides,
  };
}

class Recorder implements CopyReporter {
  readonly copies: string[] = [];
  readonly directories: string[] = [];
  readonly skips: string[] = [];
  readonly failures: string[] = [];
  readonly plans: string[] = [];
  moved = 0;
  total: { files: number; bytes: number } | null = null;
  copied(from: string, to: string): void {
    this.copies.push(`${from} -> ${to}`);
  }
  createdDirectory(to: string): void {
    this.directories.push(to);
  }
  skipped(subject: string, reason: string): void {
    this.skips.push(`${subject}: ${reason}`);
  }
  failed(subject: string, message: string): void {
    this.failures.push(`${subject}: ${message}`);
  }
  planned(line: string): void {
    this.plans.push(line);
  }
  progress(bytes: number): void {
    this.moved += bytes;
  }
  totals(files: number, bytes: number): void {
    this.total = { files, bytes };
  }
}

interface CopyRun {
  operands: string[];
  options?: Partial<CopyOptions>;
  tuning?: Partial<CopyTuning>;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  signal?: AbortSignal;
}

async function copy(run: CopyRun) {
  const resolved = options(run.options);
  const plan = planCopy(run.operands, resolved, cwd);
  const reporter = new Recorder();
  const stats = await new Copier(
    objects,
    resolved,
    reporter,
    { cwd, stdin: run.stdin ?? new PassThrough().end(), stdout: run.stdout ?? new PassThrough() },
    run.signal ?? new AbortController().signal,
    run.tuning,
  ).run(plan);
  return { stats, reporter };
}

function local(path: string, content = "", mode?: number): string {
  const full = join(cwd, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
  if (mode !== undefined) chmodSync(full, mode);
  return full;
}

function body(key: string): string | undefined {
  return s3.objects.get(key)?.body.toString("utf8");
}

function leftovers(directory: string): string[] {
  return readdirSync(directory, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".part"));
}

describe("parseOperand", () => {
  it("parses disk paths relative to the root or absolute under /mnt/archil", () => {
    expect(parseOperand("archil:", cwd)).toEqual({
      kind: "remote",
      written: "archil:",
      key: "",
      trailingSlash: true,
      name: null,
    });
    expect(parseOperand("archil:a/b/", cwd)).toMatchObject({ key: "a/b", trailingSlash: true, name: "b" });
    expect(parseOperand("archil:/mnt/archil/a//./b", cwd)).toMatchObject({ key: "a/b", trailingSlash: false });
    expect(parseOperand("archil:a/.", cwd)).toMatchObject({ key: "a", name: null, trailingSlash: true });
    expect(parseOperand("archil:a/..", cwd)).toMatchObject({ key: "", name: null });
  });

  it("parses local paths, including names that start with archil: behind ./", () => {
    expect(parseOperand("./archil:x", cwd)).toMatchObject({
      kind: "local",
      path: join(cwd, "archil:x"),
      name: "archil:x",
    });
    expect(parseOperand("dir/", cwd)).toMatchObject({
      kind: "local",
      path: join(cwd, "dir"),
      trailingSlash: true,
      name: "dir",
    });
    expect(parseOperand(".", cwd)).toMatchObject({ kind: "local", path: cwd, name: null });
    expect(parseOperand("dir/.", cwd)).toMatchObject({ name: null, trailingSlash: true });
    expect(parseOperand("/", cwd)).toMatchObject({ path: "/", name: null });
    expect(parseOperand("-", cwd)).toEqual({ kind: "stdio", written: "-" });
  });

  it.each([
    ["archil:/etc/passwd", "outside that workspace"],
    ["archil:..", "outside that workspace"],
    ["archil:.archil/x", "reserved .archil namespace"],
    ["", "an operand is empty."],
  ])("rejects %j", (raw, message) => {
    expect(() => parseOperand(raw, cwd)).toThrow(ConfigError);
    expect(() => parseOperand(raw, cwd)).toThrow(message);
  });
});

describe("planCopy", () => {
  it("classifies uploads and downloads", () => {
    expect(planCopy(["a", "b", "archil:d/"], options(), cwd).direction).toBe("upload");
    expect(planCopy(["-", "archil:f"], options(), cwd).direction).toBe("upload");
    expect(planCopy(["archil:a", "archil:b", "."], options(), cwd).direction).toBe("download");
    expect(planCopy(["archil:a", "-"], options(), cwd).direction).toBe("download");
  });

  it.each([
    [["a", "b"], {}, "one side must be on the disk"],
    [["archil:a", "archil:b"], {}, "both sides are on the disk"],
    [["a", "archil:b", "c"], {}, "one side must be on the disk"],
    [["archil:a", "."], { preserve: true }, "--preserve applies only to uploads"],
    [["-", "-"], {}, '"-" may appear only once.'],
    [["-", "a", "archil:b"], {}, '"-" copies a single file'],
    [["a", "archil:b"], { excludes: ["/"] }, "matches nothing"],
    [["a", "archil:b"], { excludes: ["!x"] }, "--exclude=!x"],
  ])("rejects %j with %j", (operands, overrides, message) => {
    expect(() => planCopy(operands, options(overrides), cwd)).toThrow(ConfigError);
    expect(() => planCopy(operands, options(overrides), cwd)).toThrow(message);
  });
});

describe("uploads", () => {
  it("uploads one file with read and execute bits, or exact rwx bits with --preserve", async () => {
    local("run.sh", "#!/bin/sh\n", 0o777);
    const { stats, reporter } = await copy({ operands: ["run.sh", "archil:bin/run.sh"] });
    expect(stats).toMatchObject({ files: 1, bytes: 10, failed: 0 });
    expect(s3.objects.get("bin/run.sh")).toMatchObject({ mode: "755" });
    expect(reporter.copies).toEqual(["run.sh -> archil:bin/run.sh"]);
    expect(reporter.moved).toBe(10);
    await copy({ operands: ["run.sh", "archil:bin/exact.sh"], options: { preserve: true } });
    expect(s3.objects.get("bin/exact.sh")).toMatchObject({ mode: "777" });
  });

  it("puts a file inside an existing directory, or a DEST ending in /, under its own name", async () => {
    local("a.txt", "A");
    s3.mkdir("d");
    await copy({ operands: ["a.txt", "archil:d"] });
    await copy({ operands: ["a.txt", "archil:new/"] });
    await copy({ operands: ["a.txt", "archil:"] });
    expect(body("d/a.txt")).toBe("A");
    expect(body("new/a.txt")).toBe("A");
    expect(body("a.txt")).toBe("A");
  });

  it("replaces an existing file by default and skips it with --no-clobber", async () => {
    local("a.txt", "new");
    s3.put("a.txt", "old");
    const kept = await copy({ operands: ["a.txt", "archil:a.txt"], options: { noClobber: true } });
    expect(kept.stats).toMatchObject({ files: 0, skipped: 1, failed: 0 });
    expect(kept.reporter.skips).toEqual(["archil:a.txt: already exists."]);
    expect(body("a.txt")).toBe("old");
    expect(s3.requestsFor("PUT").at(-1)?.headers["if-none-match"]).toBe("*");
    await copy({ operands: ["a.txt", "archil:a.txt"] });
    expect(body("a.txt")).toBe("new");
  });

  it("copies a directory tree with markers, keeps existing directories' modes, and follows cp naming", async () => {
    local("src/a.txt", "a");
    local("src/sub/b.txt", "b");
    mkdirSync(join(cwd, "src/empty"));
    const created = await copy({ operands: ["src", "archil:dest"], options: { recursive: true } });
    expect(created.stats).toMatchObject({ files: 2, directories: 3, failed: 0 });
    expect(body("dest/a.txt")).toBe("a");
    expect(body("dest/sub/b.txt")).toBe("b");
    expect(s3.objects.has("dest/empty/")).toBe(true);
    // DEST now exists: the tree lands inside it under its own name.
    await copy({ operands: ["src", "archil:dest"], options: { recursive: true } });
    expect(body("dest/src/sub/b.txt")).toBe("b");
    // A "." source copies contents.
    await copy({ operands: ["src/.", "archil:flat"], options: { recursive: true } });
    expect(body("flat/a.txt")).toBe("a");
    const markers = s3.requestsFor("PUT").filter((request) => request.path.endsWith("/"));
    expect(markers.every((request) => request.headers["if-none-match"] === "*")).toBe(true);
  });

  it("re-sends directory modes with --preserve", async () => {
    mkdirSync(join(cwd, "d"));
    chmodSync(join(cwd, "d"), 0o700);
    s3.mkdir("d");
    await copy({ operands: ["d/.", "archil:d"], options: { recursive: true, preserve: true } });
    await copy({ operands: ["d", "archil:x"], options: { recursive: true, preserve: true } });
    expect(s3.objects.get("x/")).toMatchObject({ mode: "700" });
    expect(s3.requestsFor("PUT", `/${s3.diskId}/x/`)[0]?.headers["if-none-match"]).toBeUndefined();
  });

  it("refuses directories without -r and directories over files", async () => {
    mkdirSync(join(cwd, "d"));
    local("d/f", "x");
    const plain = await copy({ operands: ["d", "archil:d"] });
    expect(plain.reporter.failures).toEqual(["d: is a directory (use -r to copy it)."]);
    s3.put("file", "x");
    const over = await copy({ operands: ["d", "archil:file"], options: { recursive: true } });
    expect(over.reporter.failures).toEqual(["archil:file: is a file; a directory cannot replace it."]);
    expect(body("file")).toBe("x");
  });

  it("requires a directory DEST for several sources", async () => {
    local("a", "a");
    local("b", "b");
    s3.put("f", "x");
    expect((await copy({ operands: ["a", "b", "archil:nowhere"] })).reporter.failures).toEqual([
      'archil:nowhere: is not a directory. End DEST with "/" to create it.',
    ]);
    expect((await copy({ operands: ["a", "b", "archil:f"] })).reporter.failures).toEqual([
      "archil:f: is a file, not a directory.",
    ]);
    const made = await copy({ operands: ["a", "b", "archil:made/"] });
    expect(made.stats.files).toBe(2);
    expect(body("made/b")).toBe("b");
  });

  it("reports a missing SOURCE as a failure and keeps going", async () => {
    local("ok", "1");
    const { stats, reporter } = await copy({ operands: ["missing", "ok", "archil:d/"] });
    expect(stats).toMatchObject({ files: 1, failed: 1 });
    expect(reporter.failures).toEqual(["missing: does not exist."]);
  });

  it("skips symlinks inside trees unless -L, follows named ones, and stops at loops", async () => {
    local("t/real.txt", "r");
    symlinkSync("real.txt", join(cwd, "t/link.txt"));
    symlinkSync("missing", join(cwd, "t/broken"));
    symlinkSync(".", join(cwd, "t/self"));
    symlinkSync("t/real.txt", join(cwd, "named"));
    const plain = await copy({ operands: ["t", "archil:p"], options: { recursive: true } });
    expect(plain.reporter.skips.sort()).toEqual([
      "t/broken: is a symlink (use -L to follow symlinks).",
      "t/link.txt: is a symlink (use -L to follow symlinks).",
      "t/self: is a symlink (use -L to follow symlinks).",
    ]);
    expect(s3.objects.has("p/link.txt")).toBe(false);
    const followed = await copy({ operands: ["t", "archil:f"], options: { recursive: true, dereference: true } });
    expect(body("f/link.txt")).toBe("r");
    expect(followed.reporter.skips.sort()).toEqual(["t/broken: is a broken symlink.", "t/self: is a symlink loop."]);
    await copy({ operands: ["named", "archil:named"] });
    expect(body("named")).toBe("r");
  });

  it("excludes by name at any depth, by path below SOURCE, and directories only with a trailing /", async () => {
    local("p/keep.txt", "k");
    local("p/x.log", "l");
    local("p/deep/y.log", "l");
    local("p/node_modules/m.js", "m");
    local("p/lib/node_modules/m.js", "m");
    local("p/build", "file named build");
    local("p/sub/build/out.o", "o");
    local("p/docs/a.md", "a");
    local("p/other/docs/a.md", "a");
    await copy({
      operands: ["p", "archil:q"],
      options: { recursive: true, excludes: ["*.log", "node_modules", "build/", "docs/**"] },
    });
    const keys = [...s3.objects.keys()].filter((key) => !key.endsWith("/")).sort();
    expect(keys).toEqual(["q/build", "q/keep.txt", "q/other/docs/a.md"]);
  });

  it("refuses to write into the reserved .archil namespace at the disk root", async () => {
    local("tree/.archil/x", "x");
    local("tree/ok", "1");
    const { stats, reporter } = await copy({ operands: ["tree/.", "archil:"], options: { recursive: true } });
    expect(reporter.failures).toEqual(["archil:.archil: is in the provider's reserved .archil namespace."]);
    expect(stats.files).toBe(1);
  });

  it("uploads large files in parts with the file's mode, and assembles them in order", async () => {
    const content = Buffer.alloc(Math.floor(2.5 * MIB));
    for (let index = 0; index < content.length; index++) content[index] = index % 251;
    writeFileSync(join(cwd, "big.bin"), content);
    chmodSync(join(cwd, "big.bin"), 0o640);
    const { stats, reporter } = await copy({
      operands: ["big.bin", "archil:big.bin"],
      tuning: { multipartThreshold: MIB, partBytes: MIB },
    });
    expect(stats).toMatchObject({ files: 1, failed: 0, bytes: content.length });
    expect(s3.objects.get("big.bin")?.body.equals(content)).toBe(true);
    expect(s3.objects.get("big.bin")?.mode).toBe("640");
    expect(s3.requestsFor("PUT").filter((request) => request.query.has("partNumber"))).toHaveLength(3);
    expect(reporter.moved).toBe(content.length);
    expect(s3.uploads.size).toBe(0);
  });

  it("gives uploaded files, multipart uploads and created directories the configured owner", async () => {
    objects = new ObjectClient({
      baseUrl: s3.baseUrl,
      diskId: s3.diskId,
      apiKey: "key-test",
      owner: { uid: 1000, gid: 1000 },
    });
    local("tree/small.txt", "small");
    writeFileSync(join(cwd, "tree/big.bin"), Buffer.alloc(2 * MIB, 1));
    mkdirSync(join(cwd, "tree/empty"));
    const { stats } = await copy({
      operands: ["tree", "archil:dest/"],
      options: { recursive: true },
      tuning: { multipartThreshold: MIB, partBytes: MIB },
    });
    expect(stats).toMatchObject({ files: 2, failed: 0 });
    const creating = [
      ...s3.requestsFor("PUT").filter((request) => !request.query.has("partNumber")),
      ...s3.requestsFor("POST").filter((request) => request.query.has("uploads")),
    ];
    // The directory markers, the small file and the multipart upload.
    expect(creating.map((request) => request.path).sort()).toEqual([
      `/${s3.diskId}/dest/tree/`,
      `/${s3.diskId}/dest/tree/big.bin`,
      `/${s3.diskId}/dest/tree/empty/`,
      `/${s3.diskId}/dest/tree/small.txt`,
    ]);
    for (const request of creating)
      expect(request.headers).toMatchObject({ "x-archil-uid": "1000", "x-archil-gid": "1000" });
  });

  it("aborts the multipart upload when a part fails", async () => {
    writeFileSync(join(cwd, "big.bin"), Buffer.alloc(3 * MIB, 7));
    s3.intercept = (request, response, recorded) => {
      if (recorded.query.get("partNumber") !== "2") return false;
      request.resume();
      response.writeHead(400, { "content-type": "application/xml" });
      response.end("<Error><Code>InvalidPart</Code><Message>bad part</Message></Error>");
      return true;
    };
    const { stats, reporter } = await copy({
      operands: ["big.bin", "archil:big.bin"],
      tuning: { multipartThreshold: MIB, partBytes: MIB },
    });
    expect(stats).toMatchObject({ files: 0, failed: 1 });
    expect(reporter.failures[0]).toContain("archil:big.bin: The object service rejected UploadPart");
    expect(s3.objects.has("big.bin")).toBe(false);
    expect(s3.uploads.size).toBe(0);
    expect(s3.requestsFor("DELETE").some((request) => request.query.has("uploadId"))).toBe(true);
  });

  it("checks for an existing target before a --no-clobber multipart upload", async () => {
    writeFileSync(join(cwd, "big.bin"), Buffer.alloc(2 * MIB));
    s3.put("big.bin", "old");
    const { stats } = await copy({
      operands: ["big.bin", "archil:big.bin"],
      options: { noClobber: true },
      tuning: { multipartThreshold: MIB, partBytes: MIB },
    });
    expect(stats).toMatchObject({ skipped: 1, failed: 0 });
    expect(s3.requestsFor("POST")).toHaveLength(0);
    expect(body("big.bin")).toBe("old");
  });

  it("retries a write whose outcome was unknown, sending the same bytes", async () => {
    local("a.txt", "abc");
    let dropped = false;
    s3.intercept = (request) => {
      if (request.method !== "PUT" || dropped) return false;
      dropped = true;
      request.socket.destroy();
      return true;
    };
    const { stats } = await copy({ operands: ["a.txt", "archil:a.txt"] });
    expect(stats).toMatchObject({ files: 1, failed: 0 });
    expect(body("a.txt")).toBe("abc");
    expect(s3.requestsFor("PUT")).toHaveLength(2);
  });

  it("does not repeat an unknown --no-clobber write, which could misreport its own write as existing", async () => {
    local("a.txt", "abc");
    s3.intercept = (request) => {
      if (request.method !== "PUT") return false;
      request.socket.destroy();
      return true;
    };
    const { stats, reporter } = await copy({ operands: ["a.txt", "archil:a.txt"], options: { noClobber: true } });
    expect(stats).toMatchObject({ files: 0, failed: 1 });
    expect(reporter.failures[0]).toContain("may or may not have been applied");
    expect(s3.requestsFor("PUT")).toHaveLength(1);
  });

  it.skipIf(process.getuid?.() === 0)(
    "reports an unreadable local file as a local failure, without retrying it as a network error",
    async () => {
      local("secret.txt", "abc", 0o000);
      const started = Date.now();
      const { stats, reporter } = await copy({ operands: ["secret.txt", "archil:secret.txt"] });
      expect(stats).toMatchObject({ files: 0, failed: 1 });
      expect(reporter.failures).toEqual(["secret.txt: permission denied."]);
      expect(s3.objects.has("secret.txt")).toBe(false);
      // One attempt at most reached the service, and no retry backoff was spent.
      expect(s3.requestsFor("PUT").length).toBeLessThanOrEqual(1);
      expect(Date.now() - started).toBeLessThan(450);
    },
  );

  it("stops reading standard input when interrupted", async () => {
    const controller = new AbortController();
    const stdin = new PassThrough();
    stdin.write("partial");
    setTimeout(() => controller.abort(), 30);
    const { stats } = await copy({ operands: ["-", "archil:never.txt"], stdin, signal: controller.signal });
    expect(stats).toMatchObject({ interrupted: true, files: 0 });
    expect(s3.objects.has("never.txt")).toBe(false);
  });

  it("uploads standard input as one PUT when small and in parts when large", async () => {
    await copy({ operands: ["-", "archil:small.txt"], stdin: new PassThrough().end("from stdin") });
    expect(body("small.txt")).toBe("from stdin");
    expect(s3.objects.get("small.txt")?.mode).toBe("644");
    const large = Buffer.alloc(Math.floor(2.5 * MIB), 3);
    const stdin = new PassThrough();
    stdin.end(large);
    const { stats } = await copy({ operands: ["-", "archil:large.bin"], stdin, tuning: { partBytes: MIB } });
    expect(stats).toMatchObject({ files: 1, bytes: large.length });
    expect(s3.objects.get("large.bin")?.body.equals(large)).toBe(true);
    expect(s3.requestsFor("PUT").filter((request) => request.query.has("partNumber"))).toHaveLength(3);
  });

  it("refuses standard input into a directory", async () => {
    s3.mkdir("d");
    const { reporter } = await copy({ operands: ["-", "archil:d"], stdin: new PassThrough().end("x") });
    expect(reporter.failures).toEqual(["archil:d: is a directory; name the file to create from standard input."]);
  });

  it("describes a dry run without writing", async () => {
    local("t/a.txt", "abc");
    s3.put("t/a.txt", "old");
    const { stats, reporter } = await copy({
      operands: ["t", "archil:"],
      options: { recursive: true, dryRun: true, noClobber: true },
    });
    // t exists on the disk and a.txt would be kept: nothing to do.
    expect(reporter.plans).toEqual([]);
    expect(reporter.skips).toEqual(["archil:t/a.txt: already exists."]);
    expect(stats).toMatchObject({ files: 0, directories: 0, skipped: 1 });
    const plain = await copy({ operands: ["t", "archil:u"], options: { recursive: true, dryRun: true } });
    expect(plain.reporter.plans.sort()).toEqual(["mkdir archil:u", "upload t/a.txt -> archil:u/a.txt (3 B)"]);
    expect(s3.objects.has("u/")).toBe(false);
    expect(s3.requestsFor("PUT")).toHaveLength(0);
  });
});

describe("downloads", () => {
  it("downloads a file to a name, into a directory, or into a DEST ending in /", async () => {
    s3.put("d/a.txt", "A");
    mkdirSync(join(cwd, "into"));
    await copy({ operands: ["archil:d/a.txt", "named.txt"] });
    await copy({ operands: ["archil:d/a.txt", "into"] });
    const made = await copy({ operands: ["archil:d/a.txt", "made/"] });
    expect(readFileSync(join(cwd, "named.txt"), "utf8")).toBe("A");
    expect(readFileSync(join(cwd, "into/a.txt"), "utf8")).toBe("A");
    expect(readFileSync(join(cwd, "made/a.txt"), "utf8")).toBe("A");
    expect(made.reporter.directories).toEqual(["made/"]);
    expect(leftovers(cwd)).toEqual([]);
  });

  it("downloads a tree with empty directories, cp naming and the root's contents", async () => {
    s3.put("p/a.txt", "a");
    s3.put("p/sub/b.txt", "b");
    s3.mkdir("p/empty");
    s3.put(".archil/internal", "x");
    const first = await copy({ operands: ["archil:p", "out"], options: { recursive: true } });
    expect(first.stats).toMatchObject({ files: 2, failed: 0 });
    expect(readFileSync(join(cwd, "out/sub/b.txt"), "utf8")).toBe("b");
    expect(statSync(join(cwd, "out/empty")).isDirectory()).toBe(true);
    await copy({ operands: ["archil:p", "out"], options: { recursive: true } });
    expect(readFileSync(join(cwd, "out/p/a.txt"), "utf8")).toBe("a");
    await copy({ operands: ["archil:", "root"], options: { recursive: true } });
    expect(readFileSync(join(cwd, "root/p/a.txt"), "utf8")).toBe("a");
    expect(existsSync(join(cwd, "root/.archil"))).toBe(false);
  });

  it("refuses a directory without -r", async () => {
    s3.put("p/a.txt", "a");
    const { reporter } = await copy({ operands: ["archil:p", "out"] });
    expect(reporter.failures).toEqual(["archil:p: is a directory (use -r to copy it)."]);
  });

  it("reports missing sources and continues with the rest", async () => {
    s3.put("a", "1");
    mkdirSync(join(cwd, "d"));
    const { stats, reporter } = await copy({ operands: ["archil:nope", "archil:a", "d"] });
    expect(reporter.failures).toEqual(["archil:nope: does not exist."]);
    expect(stats).toMatchObject({ files: 1, failed: 1 });
  });

  it("excludes and prunes, including implicit directories without markers", async () => {
    s3.put("p/keep.txt", "k");
    s3.put("p/x.log", "l");
    s3.objects.set("p/node_modules/deep/m.js", { body: Buffer.from("m"), mode: null });
    s3.put("p/build/out.o", "o");
    const { stats } = await copy({
      operands: ["archil:p", "out"],
      options: { recursive: true, excludes: ["*.log", "node_modules", "build/"] },
    });
    expect(stats.files).toBe(1);
    expect(readdirSync(join(cwd, "out")).sort()).toEqual(["keep.txt"]);
  });

  it("skips symlinks and special files on the disk", async () => {
    s3.put("p/a", "a");
    s3.special.add("p/link");
    const { stats, reporter } = await copy({ operands: ["archil:p", "out"], options: { recursive: true } });
    expect(stats).toMatchObject({ files: 1, skipped: 1, failed: 0 });
    expect(reporter.skips).toEqual(["archil:p/link: is a symlink or special file, which the object API cannot read."]);
    expect(leftovers(cwd)).toEqual([]);
  });

  it("refuses keys that would escape the destination", async () => {
    s3.objects.set("p/../evil", { body: Buffer.from("x"), mode: null });
    s3.put("p/ok", "ok");
    const { stats, reporter } = await copy({ operands: ["archil:p", "out"], options: { recursive: true } });
    expect(reporter.failures).toEqual(["archil:p/../evil: has a name that cannot be written safely to a local path."]);
    expect(stats.files).toBe(1);
    expect(existsSync(join(cwd, "evil"))).toBe(false);
  });

  it("replaces existing files by default and keeps them with --no-clobber", async () => {
    s3.put("a.txt", "remote");
    local("a.txt", "local");
    const kept = await copy({ operands: ["archil:a.txt", "a.txt"], options: { noClobber: true } });
    expect(kept.stats).toMatchObject({ skipped: 1, files: 0 });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("local");
    await copy({ operands: ["archil:a.txt", "a.txt"] });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("remote");
    expect(leftovers(cwd)).toEqual([]);
  });

  it("fails a file whose local target is a directory, and a tree whose DEST is a file", async () => {
    s3.put("p/sub", "file on disk");
    mkdirSync(join(cwd, "out/sub"), { recursive: true });
    const clash = await copy({ operands: ["archil:p/.", "out"], options: { recursive: true } });
    expect(clash.reporter.failures).toEqual(["out/sub: is a directory; a file cannot replace it."]);
    local("plain", "x");
    const tree = await copy({ operands: ["archil:p", "plain"], options: { recursive: true } });
    expect(tree.reporter.failures).toEqual(["plain: is a file; a directory cannot replace it."]);
  });

  it("resumes an interrupted body with a ranged read pinned to the ETag", async () => {
    const content = Buffer.alloc(200_000);
    for (let index = 0; index < content.length; index++) content[index] = index % 256;
    s3.put("big", content);
    let cut = false;
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "GET" || cut) return false;
      cut = true;
      response.writeHead(200, { "content-length": String(content.length), etag: `"etag-${content.length}"` });
      response.write(content.subarray(0, 100_000), () => response.socket?.destroy());
      return true;
    };
    const { stats } = await copy({ operands: ["archil:big", "big"] });
    expect(stats).toMatchObject({ files: 1, failed: 0, bytes: content.length });
    expect(readFileSync(join(cwd, "big")).equals(content)).toBe(true);
    const resumed = s3.requestsFor("GET").at(-1);
    expect(resumed?.headers.range).toMatch(/^bytes=\d+-$/u);
    expect(resumed?.headers["if-match"]).toBe(`"etag-${content.length}"`);
    expect(leftovers(cwd)).toEqual([]);
  });

  it("fails, and cleans up, when the object changes during a resumed download", async () => {
    s3.put("big", Buffer.alloc(200_000, 1));
    let cut = false;
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "GET" || cut) return false;
      cut = true;
      response.writeHead(200, { "content-length": "200000", etag: '"etag-200000"' });
      response.write(Buffer.alloc(100_000, 1), () => {
        s3.put("big", Buffer.alloc(150_000, 2));
        response.socket?.destroy();
      });
      return true;
    };
    const { stats, reporter } = await copy({ operands: ["archil:big", "big"] });
    expect(stats).toMatchObject({ files: 0, failed: 1 });
    expect(reporter.failures).toEqual(["archil:big: changed while it was being copied."]);
    expect(existsSync(join(cwd, "big"))).toBe(false);
    expect(leftovers(cwd)).toEqual([]);
  });

  it("streams a file to standard output", async () => {
    s3.put("a.txt", "to stdout");
    const stdout = new PassThrough();
    const chunks: Buffer[] = [];
    stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    const { stats } = await copy({ operands: ["archil:a.txt", "-"], stdout });
    expect(stats.files).toBe(1);
    expect(Buffer.concat(chunks).toString()).toBe("to stdout");
    s3.mkdir("d");
    const directory = await copy({ operands: ["archil:d", "-"] });
    expect(directory.reporter.failures).toEqual(["archil:d: is a directory; only a file can go to standard output."]);
  });

  it("fails quietly when standard output is closed by its reader", async () => {
    s3.put("big", Buffer.alloc(2 * MIB, 7));
    const stdout = new Writable({
      highWaterMark: 1024,
      write(_chunk, _encoding, callback) {
        callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      },
    });
    const { stats, reporter } = await copy({ operands: ["archil:big", "-"], stdout });
    expect(stats).toMatchObject({ files: 0, failed: 1 });
    expect(reporter.failures).toEqual(["archil:big: standard output was closed before the copy finished."]);
  });

  it("does not count a slow consumer as an idle download", async () => {
    const content = Buffer.alloc(300_000, 5);
    s3.put("big", content);
    let written = 0;
    const stdout = new Writable({
      highWaterMark: 1024,
      write(chunk: Buffer, _encoding, callback) {
        written += chunk.byteLength;
        setTimeout(callback, written === chunk.byteLength ? 250 : 0);
      },
    });
    const { stats } = await copy({ operands: ["archil:big", "-"], stdout, tuning: { idleMs: 100 } });
    expect(stats).toMatchObject({ files: 1, failed: 0, bytes: content.length });
    expect(written).toBe(content.length);
    expect(s3.requestsFor("GET")).toHaveLength(1);
  });

  it("keeps resuming a download that makes progress on every attempt", async () => {
    const content = Buffer.alloc(100_000);
    for (let index = 0; index < content.length; index++) content[index] = index % 251;
    s3.put("big", content);
    let cuts = 0;
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "GET" || cuts >= 4) return false;
      cuts++;
      const start = Number(/^bytes=(\d+)-$/u.exec(String(recorded.headers.range ?? ""))?.[1] ?? 0);
      const etag = `"etag-${content.length}"`;
      if (start === 0) response.writeHead(200, { "content-length": String(content.length), etag });
      else
        response.writeHead(206, {
          "content-length": String(content.length - start),
          "content-range": `bytes ${start}-${content.length - 1}/${content.length}`,
          etag,
        });
      response.write(content.subarray(start, start + 10_000), () => response.socket?.destroy());
      return true;
    };
    const { stats } = await copy({ operands: ["archil:big", "big"] });
    // Four broken attempts would exhaust the limit if progress did not start the count over.
    expect(cuts).toBe(4);
    expect(stats).toMatchObject({ files: 1, failed: 0, bytes: content.length });
    expect(readFileSync(join(cwd, "big")).equals(content)).toBe(true);
  }, 15_000);

  it("stops promptly when interrupted and leaves no temporary files", async () => {
    s3.put("slow", Buffer.alloc(1000));
    const controller = new AbortController();
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "GET") return false;
      response.writeHead(200, { "content-length": "1000", etag: '"etag-1000"' });
      response.write(Buffer.alloc(10), () => controller.abort());
      return true;
    };
    const { stats } = await copy({ operands: ["archil:slow", "slow"], signal: controller.signal });
    expect(stats).toMatchObject({ interrupted: true, files: 0 });
    expect(existsSync(join(cwd, "slow"))).toBe(false);
    expect(leftovers(cwd)).toEqual([]);
  });
});

describe("formatBytes", () => {
  it("uses binary units", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512.4)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(70_000_000)).toBe("66.8 MiB");
  });
});

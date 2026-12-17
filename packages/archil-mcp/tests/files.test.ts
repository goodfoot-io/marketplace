/**
 * Exercises the seven native file tools against an in-memory fake S3 object API,
 * covering path policy, line pages, edits, exclusions, paging budgets, conflicts and encoding.
 *
 * @summary Unit tests for the native file tools
 */

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, type Limits } from "../src/config.js";
import { DomainError } from "../src/errors.js";
import { decodeContent, type FileToolOptions, FileTools, TEXT_SCAN_BYTES } from "../src/files.js";
import { ObjectClient } from "../src/object-client.js";
import { resultBytes as renderedBytes } from "../src/result-budget.js";
import { TokenCodec } from "../src/tokens.js";
import { FakeS3 } from "./helpers/fake-s3.js";

let s3: FakeS3;
let files: FileTools;

function tools(overrides: Partial<Limits> = {}, options: FileToolOptions = {}, budgetMs = 30_000): FileTools {
  const objects = new ObjectClient({
    baseUrl: s3.baseUrl,
    diskId: s3.diskId,
    apiKey: "key-test",
    operationBudgetMs: budgetMs,
  });
  return new FileTools(objects, { ...DEFAULT_LIMITS, ...overrides }, new TokenCodec(), options);
}

beforeEach(async () => {
  s3 = new FakeS3();
  await s3.start();
  files = tools();
});
afterEach(async () => {
  await s3.stop();
});

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
  return "NO_ERROR";
}

describe("read_file", () => {
  it("returns strict UTF-8 or base64 with metadata", async () => {
    s3.put("notes/a.txt", "﻿hé\n");
    expect(await files.readFile({ path: "notes/a.txt", encoding: "utf8" })).toEqual({
      resultKind: "file",
      path: "/mnt/archil/notes/a.txt",
      encoding: "utf8",
      content: "﻿hé\n",
      sizeBytes: 7,
      etag: "etag-7",
      lastModified: "2026-12-09T01:21:33.000Z",
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      truncated: false,
    });
    s3.put("bin", Buffer.from([0, 255, 1]));
    expect(await code(files.readFile({ path: "/mnt/archil/bin", encoding: "utf8" }))).toBe("INVALID_ENCODING");
    expect(await files.readFile({ path: "bin", encoding: "base64" })).toMatchObject({ content: "AP8B", sizeBytes: 3 });
  });

  it("enforces the size bound without partial content", async () => {
    s3.put("big", Buffer.alloc(DEFAULT_LIMITS.fileBytes + 1));
    s3.put("exact", Buffer.alloc(DEFAULT_LIMITS.fileBytes));
    expect(await code(files.readFile({ path: "big", encoding: "base64" }))).toBe("FILE_TOO_LARGE");
    expect(await files.readFile({ path: "exact", encoding: "base64" })).toMatchObject({
      sizeBytes: DEFAULT_LIMITS.fileBytes,
    });
  });

  it("distinguishes directories, absent paths, special files and outside paths", async () => {
    s3.mkdir("dir");
    s3.put("implicit/child.txt", "x");
    s3.objects.delete("implicit/");
    s3.special.add("link");
    expect(await code(files.readFile({ path: ".", encoding: "utf8" }))).toBe("IS_DIRECTORY");
    expect(await code(files.readFile({ path: "dir", encoding: "utf8" }))).toBe("IS_DIRECTORY");
    expect(await code(files.readFile({ path: "implicit", encoding: "utf8" }))).toBe("IS_DIRECTORY");
    expect(await code(files.readFile({ path: "missing", encoding: "utf8" }))).toBe("NOT_FOUND");
    expect(await code(files.readFile({ path: "link", encoding: "utf8" }))).toBe("UNSUPPORTED_FILE_TYPE");
    expect(await code(files.readFile({ path: "/etc/os-release", encoding: "utf8" }))).toBe("UNSUPPORTED_PATH");
    expect(s3.requests.filter((entry) => entry.path.includes("etc"))).toEqual([]);
  });
});

describe("file owner", () => {
  it("writes and edits files with the configured owner, and with none by default", async () => {
    const owned = new FileTools(
      new ObjectClient({ baseUrl: s3.baseUrl, diskId: s3.diskId, apiKey: "key-test", owner: { uid: 1000, gid: 1000 } }),
      DEFAULT_LIMITS,
      new TokenCodec(),
    );
    await owned.writeFile({ path: "new/dir/a.txt", content: "one\n", encoding: "utf8", mode: 420 });
    await owned.editFile({ path: "new/dir/a.txt", edits: [{ oldText: "one", newText: "two", replaceAll: false }] });
    await files.writeFile({ path: "b.txt", content: "x", encoding: "utf8", mode: 420 });
    const [written, edited, plain] = s3.requestsFor("PUT");
    expect(written?.headers).toMatchObject({ "x-archil-uid": "1000", "x-archil-gid": "1000" });
    expect(edited?.headers).toMatchObject({ "x-archil-uid": "1000", "x-archil-gid": "1000" });
    expect(plain?.headers).not.toHaveProperty("x-archil-uid");
    expect(plain?.headers).not.toHaveProperty("x-archil-gid");
  });
});

describe("write_file", () => {
  it("replaces a file with the requested mode and returns no content", async () => {
    const result = await files.writeFile({
      path: "a/b.txt",
      content: "Build completed.\n",
      encoding: "utf8",
      mode: 493,
    });
    expect(result).toEqual({
      resultKind: "file",
      path: "/mnt/archil/a/b.txt",
      sizeBytes: 17,
      mode: 493,
      etag: "etag-17",
    });
    expect(s3.objects.get("a/b.txt")?.mode).toBe("755");
    await files.writeFile({ path: "empty", content: "", encoding: "utf8", mode: 420 });
    expect(s3.objects.get("empty")?.body.byteLength).toBe(0);
    expect(s3.objects.get("empty")?.mode).toBe("644");
    await files.writeFile({ path: "bin", content: "AAECAw==", encoding: "base64", mode: 420 });
    expect([...(s3.objects.get("bin")?.body ?? [])]).toEqual([0, 1, 2, 3]);
  });

  it("rejects invalid content before writing", async () => {
    for (const content of ["AAECAw", "AAECAw=", "AAECAx==", "AA ECAw==", "AA-_Aw==", "====", "AAECAw==="])
      expect(await code(files.writeFile({ path: "x", content, encoding: "base64", mode: 420 }))).toBe(
        "INVALID_ENCODING",
      );
    expect(await code(files.writeFile({ path: "x", content: "a\uD800b", encoding: "utf8", mode: 420 }))).toBe(
      "INVALID_ENCODING",
    );
    expect(await code(files.writeFile({ path: "x", content: "\uDC00", encoding: "utf8", mode: 420 }))).toBe(
      "INVALID_ENCODING",
    );
    const tooBig = Buffer.alloc(DEFAULT_LIMITS.fileBytes + 1).toString("base64");
    expect(await code(files.writeFile({ path: "x", content: tooBig, encoding: "base64", mode: 420 }))).toBe(
      "FILE_TOO_LARGE",
    );
    expect(s3.requestsFor("PUT")).toEqual([]);
  });

  it("rejects reserved, directory, root and outside targets", async () => {
    s3.mkdir("dir");
    expect(await code(files.writeFile({ path: ".archil/x", content: "", encoding: "utf8", mode: 420 }))).toBe(
      "RESERVED_PATH",
    );
    expect(await files.writeFile({ path: "a/.archil", content: "", encoding: "utf8", mode: 420 })).toMatchObject({
      path: "/mnt/archil/a/.archil",
    });
    expect(await code(files.writeFile({ path: "dir/", content: "", encoding: "utf8", mode: 420 }))).toBe(
      "IS_DIRECTORY",
    );
    expect(await code(files.writeFile({ path: "/mnt/archil", content: "", encoding: "utf8", mode: 420 }))).toBe(
      "IS_DIRECTORY",
    );
    expect(await code(files.writeFile({ path: "dir", content: "x", encoding: "utf8", mode: 420 }))).toBe(
      "IS_DIRECTORY",
    );
    expect(await code(files.writeFile({ path: "../x", content: "", encoding: "utf8", mode: 420 }))).toBe(
      "UNSUPPORTED_PATH",
    );
  });

  it("resends a new-file write once when a failed attempt left it absent", async () => {
    let puts = 0;
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "PUT") return false;
      puts++;
      if (puts > 1) return false;
      response.writeHead(503, { "content-type": "application/xml", "retry-after": "0" });
      response.end("<Error><Code>SlowDown</Code><Message>busy</Message></Error>");
      return true;
    };
    const result = await files.writeFile({ path: "new.txt", content: "done\n", encoding: "utf8", mode: 420 });
    expect(result).toMatchObject({ resultKind: "file", path: "/mnt/archil/new.txt", etag: "etag-5" });
    expect(s3.objects.get("new.txt")?.body.toString()).toBe("done\n");
    expect(s3.requestsFor("PUT")).toHaveLength(2);
    expect(s3.requestsFor("GET")).toHaveLength(1);
  });
});

describe("decodeContent", () => {
  it("accepts well-formed text including astral characters", () => {
    expect(Buffer.from(decodeContent("a😀", "utf8")).toString()).toBe("a😀");
    expect(decodeContent("", "base64").byteLength).toBe(0);
  });
});

describe("stat_file", () => {
  it("reports objects, directories and absence without inventing POSIX data", async () => {
    s3.put("dir/file.txt", "abc");
    s3.put("implicit/x/y", "z");
    s3.objects.delete("implicit/");
    s3.special.add("fifo");
    expect(await files.statFile({ path: "dir/file.txt" })).toEqual({
      resultKind: "file",
      path: "/mnt/archil/dir/file.txt",
      kind: "file",
      sizeBytes: 3,
      etag: "etag-3",
      contentType: "application/octet-stream",
      lastModified: "2026-12-09T01:21:33.000Z",
    });
    expect(await files.statFile({ path: "dir" })).toEqual({
      resultKind: "file",
      path: "/mnt/archil/dir",
      kind: "directory",
      sizeBytes: null,
      etag: null,
      lastModified: "2026-12-09T01:21:33.000Z",
    });
    expect(await files.statFile({ path: "implicit" })).toMatchObject({ kind: "directory", lastModified: null });
    expect(await files.statFile({ path: "/mnt/archil" })).toMatchObject({ path: "/mnt/archil", kind: "directory" });
    expect(await code(files.statFile({ path: "missing" }))).toBe("NOT_FOUND");
    expect(await code(files.statFile({ path: "fifo" }))).toBe("UNSUPPORTED_FILE_TYPE");
  });
});

describe("paths through symbolic links", () => {
  async function errorOf(promise: Promise<unknown>): Promise<DomainError> {
    const caught = await promise.catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(DomainError);
    return caught as DomainError;
  }

  it("names a symlinked ancestor instead of reporting NOT_FOUND for every file tool", async () => {
    s3.special.add("repo/.agents/skills");
    const path = "repo/.agents/skills/name/SKILL.md";
    const readError = await errorOf(files.readFile({ path, encoding: "utf8" }));
    expect(readError.code).toBe("UNSUPPORTED_FILE_TYPE");
    expect(readError.message).toContain("/mnt/archil/repo/.agents/skills");
    expect(readError.message).toContain("do not follow symbolic links");
    expect(readError.recovery).toContain("exec_command");
    for (const error of [
      await errorOf(files.readFile({ path, encoding: "base64" })),
      await errorOf(files.editFile({ path, edits: [{ oldText: "a", newText: "b", replaceAll: false }] })),
      await errorOf(files.statFile({ path })),
    ]) {
      expect(error.code).toBe("UNSUPPORTED_FILE_TYPE");
      expect(error.message).toContain("/mnt/archil/repo/.agents/skills");
      expect(error.message).toContain("do not follow symbolic links");
      expect(error.recovery).toContain("readlink");
    }
    expect(s3.requestsFor("PUT")).toEqual([]);
  });

  it("reports NOT_DIRECTORY when a regular file is in an ancestor position", async () => {
    s3.put("blocker", "file");
    const path = "blocker/child.txt";
    for (const error of [
      await errorOf(files.readFile({ path, encoding: "utf8" })),
      await errorOf(files.readFile({ path, encoding: "base64" })),
      await errorOf(files.editFile({ path, edits: [{ oldText: "a", newText: "b", replaceAll: false }] })),
      await errorOf(files.statFile({ path })),
    ]) {
      expect(error.code).toBe("NOT_DIRECTORY");
      expect(error.message).toContain("/mnt/archil/blocker");
      expect(error.message).toContain("is a file, not a directory");
    }
    expect(s3.requestsFor("PUT")).toEqual([]);
  });

  it("keeps NOT_FOUND when every ancestor is absent", async () => {
    for (const error of [
      await errorOf(files.readFile({ path: "nothing/here/file.txt", encoding: "utf8" })),
      await errorOf(files.readFile({ path: "nothing/here/file.txt", encoding: "base64" })),
      await errorOf(
        files.editFile({ path: "missing.txt", edits: [{ oldText: "a", newText: "b", replaceAll: false }] }),
      ),
      await errorOf(files.statFile({ path: "nothing/here/file.txt" })),
    ]) {
      expect(error.code).toBe("NOT_FOUND");
    }
    expect(s3.requestsFor("HEAD").map((entry) => entry.path)).toContain("/dsk-test/nothing/here");
  });

  it("makes no ancestor HEAD requests on the success path", async () => {
    s3.put("ok/dir/a.txt", "hello");
    await files.readFile({ path: "ok/dir/a.txt", encoding: "utf8" });
    await files.readFile({ path: "ok/dir/a.txt", encoding: "base64" });
    await files.editFile({ path: "ok/dir/a.txt", edits: [{ oldText: "hello", newText: "world", replaceAll: false }] });
    expect(s3.requestsFor("HEAD")).toEqual([]);
    await files.statFile({ path: "ok/dir/a.txt" });
    expect(s3.requestsFor("HEAD").map((entry) => entry.path)).toEqual(["/dsk-test/ok/dir/a.txt"]);
  });
});

describe("trailing slash", () => {
  it("names a directory in every file tool, so a file addressed that way is refused", async () => {
    s3.put("dir/file.txt", "abc");
    expect(await code(files.statFile({ path: "dir/file.txt/" }))).toBe("NOT_DIRECTORY");
    expect(await code(files.readFile({ path: "dir/file.txt/", encoding: "utf8" }))).toBe("NOT_DIRECTORY");
    expect(await code(files.listFiles({ path: "dir/file.txt/", recursive: false, limit: 10, exclude: [] }))).toBe(
      "NOT_DIRECTORY",
    );
    expect(await code(files.readFile({ path: "dir/", encoding: "utf8" }))).toBe("IS_DIRECTORY");
    expect(await code(files.readFile({ path: "missing/", encoding: "utf8" }))).toBe("NOT_FOUND");
    expect(await files.statFile({ path: "dir/" })).toMatchObject({ kind: "directory", path: "/mnt/archil/dir" });
    expect(await code(files.glob({ pattern: "**/*.txt/", directory: ".", limit: 10, exclude: [] }))).toBe(
      "INVALID_PATTERN",
    );
    await expect(files.writeFile({ path: "new.txt/", content: "", encoding: "utf8", mode: 420 })).rejects.toThrow(
      "ends with a slash",
    );
  });
});

describe("list_files", () => {
  beforeEach(() => {
    s3.put("a.txt", "1");
    s3.put(".hidden", "1");
    s3.put("src/x.ts", "1");
    s3.put("src/deep/y.ts", "1");
    s3.mkdir("emptydir");
  });

  it("lists immediate children with directories", async () => {
    const result = await files.listFiles({ path: ".", recursive: false, limit: 1000, exclude: [] });
    expect(result).not.toHaveProperty("continuationToken");
    expect(result).toMatchObject({ resultKind: "files", path: "/mnt/archil", recursive: false });
    expect((result.entries as { path: string; kind: string }[]).map((entry) => [entry.path, entry.kind])).toEqual([
      ["/mnt/archil/.hidden", "file"],
      ["/mnt/archil/a.txt", "file"],
      ["/mnt/archil/emptydir", "directory"],
      ["/mnt/archil/src", "directory"],
    ]);
    const src = await files.listFiles({ path: "src", recursive: false, limit: 1000, exclude: [] });
    expect((src.entries as { path: string }[]).map((entry) => entry.path)).toEqual([
      "/mnt/archil/src/x.ts",
      "/mnt/archil/src/deep",
    ]);
  });

  it("lists recursive object entries without directory markers", async () => {
    const result = await files.listFiles({ path: "/mnt/archil", recursive: true, limit: 1000, exclude: [] });
    expect((result.entries as { path: string; kind: string }[]).map((entry) => entry.path)).toEqual([
      "/mnt/archil/.hidden",
      "/mnt/archil/a.txt",
      "/mnt/archil/src/deep/y.ts",
      "/mnt/archil/src/x.ts",
    ]);
  });

  it("pages across provider pages, keeping buffered entries, and binds tokens to the query", async () => {
    for (let index = 0; index < 25; index++) s3.put(`many/f${String(index).padStart(2, "0")}`, "x");
    const seen: string[] = [];
    let token: string | undefined;
    let pages = 0;
    do {
      const result = await files.listFiles({
        path: "many",
        recursive: false,
        limit: 7,
        exclude: [],
        ...(token === undefined ? {} : { continuationToken: token }),
      });
      seen.push(...(result.entries as { path: string }[]).map((entry) => entry.path));
      token = result.continuationToken as string | undefined;
      pages++;
      if (pages === 1 && token !== undefined)
        expect(
          await code(
            files.listFiles({ path: "many", recursive: false, limit: 8, exclude: [], continuationToken: token }),
          ),
        ).toBe("CURSOR_INVALID");
    } while (token !== undefined);
    expect(pages).toBe(4);
    expect(seen).toEqual(
      Array.from({ length: 25 }, (_, index) => `/mnt/archil/many/f${String(index).padStart(2, "0")}`),
    );
  });

  it("follows provider continuation tokens beyond one provider page", async () => {
    s3.intercept = (_request, _response, recorded) => {
      if (recorded.method === "GET" && recorded.query.get("list-type") === "2" && !recorded.query.has("max-keys"))
        recorded.query.set("max-keys", "3");
      return false;
    };
    for (let index = 0; index < 10; index++) s3.put(`p/f${index}`, "x");
    const result = await files.listFiles({ path: "p", recursive: true, limit: 1000, exclude: [] });
    expect((result.entries as unknown[]).length).toBe(10);
  });

  it("returns an empty listing for an existing empty directory and errors for others", async () => {
    const empty = await files.listFiles({ path: "emptydir", recursive: false, limit: 10, exclude: [] });
    expect(empty).toMatchObject({ entries: [] });
    expect(empty).not.toHaveProperty("continuationToken");
    expect(await code(files.listFiles({ path: "missing", recursive: false, limit: 10, exclude: [] }))).toBe(
      "NOT_FOUND",
    );
    expect(await code(files.listFiles({ path: "a.txt", recursive: false, limit: 10, exclude: [] }))).toBe(
      "NOT_DIRECTORY",
    );
    expect(await code(files.listFiles({ path: "/etc", recursive: false, limit: 10, exclude: [] }))).toBe(
      "UNSUPPORTED_PATH",
    );
  });
});

describe("glob", () => {
  beforeEach(() => {
    s3.put("project/src/index.ts", "1");
    s3.put("project/test/app.test.tsx", "1");
    s3.put("project/README.md", "1");
    s3.put("project/.git/config", "1");
    s3.put("other/x.ts", "1");
  });

  it("matches object paths beneath a directory, including hidden entries", async () => {
    const result = await files.glob({ pattern: "**/*.{ts,tsx}", directory: "project", limit: 100, exclude: [] });
    expect(result).toMatchObject({
      resultKind: "files",
      directory: "/mnt/archil/project",
      pattern: "**/*.{ts,tsx}",
      paths: ["/mnt/archil/project/src/index.ts", "/mnt/archil/project/test/app.test.tsx"],
      scanLimitReached: false,
    });
    expect(result).not.toHaveProperty("continuationToken");
    const hidden = await files.glob({ pattern: "**/config", directory: ".", limit: 100, exclude: [] });
    expect(hidden.paths).toEqual(["/mnt/archil/project/.git/config"]);
    const shallow = await files.glob({ pattern: "*.ts", directory: "project", limit: 100, exclude: [] });
    expect(shallow.paths).toEqual([]);
  });

  it("narrows the provider listing to the literal prefix", async () => {
    await files.glob({ pattern: "src/*.ts", directory: "project", limit: 100, exclude: [] });
    expect(s3.requestsFor("GET").at(-1)?.query.get("prefix")).toBe("project/src/");
  });

  it("anchors absolute patterns at the workspace root", async () => {
    const result = await files.glob({ pattern: "/mnt/archil/other/*.ts", directory: ".", limit: 100, exclude: [] });
    expect(result.paths).toEqual(["/mnt/archil/other/x.ts"]);
    expect(
      await code(files.glob({ pattern: "/mnt/archil/other/*.ts", directory: "project", limit: 100, exclude: [] })),
    ).toBe("INVALID_ARGUMENT");
    expect(await code(files.glob({ pattern: "/etc/*.conf", directory: ".", limit: 100, exclude: [] }))).toBe(
      "UNSUPPORTED_PATH",
    );
    expect(await code(files.glob({ pattern: "/mnt/archil-x/*", directory: ".", limit: 100, exclude: [] }))).toBe(
      "UNSUPPORTED_PATH",
    );
    expect(await code(files.glob({ pattern: "!*.ts", directory: ".", limit: 100, exclude: [] }))).toBe(
      "INVALID_PATTERN",
    );
    expect(s3.requestsFor("GET")).toHaveLength(1);
  });

  it("bounds a scan and resumes with a continuation token, even with no matches", async () => {
    const limited = tools({ globScanEntries: 2 });
    let result = await limited.glob({ pattern: "**/*.md", directory: ".", limit: 100, exclude: [] });
    expect(result).toMatchObject({ paths: [], scannedEntries: 2, scanLimitReached: true });
    expect(typeof result.continuationToken).toBe("string");
    const found: string[] = [];
    let calls = 1;
    while (result.continuationToken !== undefined) {
      result = await limited.glob({
        pattern: "**/*.md",
        directory: ".",
        limit: 100,
        exclude: [],
        continuationToken: result.continuationToken as string,
      });
      found.push(...(result.paths as string[]));
      calls++;
    }
    expect(found).toEqual(["/mnt/archil/project/README.md"]);
    expect(result.scanLimitReached).toBe(false);
    expect(calls).toBeGreaterThan(2);
  });

  it("stops at the result limit and continues from there", async () => {
    const first = await files.glob({ pattern: "**", directory: ".", limit: 2, exclude: [] });
    expect((first.paths as string[]).length).toBe(2);
    expect(first.continuationToken).not.toBeNull();
    const rest = await files.glob({
      pattern: "**",
      directory: ".",
      limit: 2,
      exclude: [],
      continuationToken: first.continuationToken as string,
    });
    expect([...(first.paths as string[]), ...(rest.paths as string[])]).toHaveLength(4);
    expect(
      await code(
        files.glob({
          pattern: "*",
          directory: ".",
          limit: 2,
          exclude: [],
          continuationToken: first.continuationToken as string,
        }),
      ),
    ).toBe("CURSOR_INVALID");
  });
});

describe("revised file contract", () => {
  it("uses NOT_FOUND and NOT_DIRECTORY for glob search roots", async () => {
    s3.put("file.txt", "x");
    s3.mkdir("empty");
    expect(await code(files.glob({ pattern: "*", directory: "missing", limit: 10, exclude: [] }))).toBe("NOT_FOUND");
    expect(await code(files.glob({ pattern: "*", directory: "file.txt", limit: 10, exclude: [] }))).toBe(
      "NOT_DIRECTORY",
    );
    const empty = await files.glob({ pattern: "*", directory: "empty", limit: 10, exclude: [] });
    expect(empty).toMatchObject({ paths: [] });
    expect(empty).not.toHaveProperty("continuationToken");
  });

  it("reports an error, not an empty listing, when directory verification fails", async () => {
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "HEAD") return false;
      response.writeHead(500);
      response.end();
      return true;
    };
    expect(await code(files.listFiles({ path: "maybe", recursive: false, limit: 10, exclude: [] }))).toBe(
      "RESOURCE_UNAVAILABLE",
    );
    expect(await code(files.glob({ pattern: "*", directory: "maybe", limit: 10, exclude: [] }))).toBe(
      "RESOURCE_UNAVAILABLE",
    );
  });

  it("returns FILE_OPERATION_TIMEOUT when a read-only call exhausts its total budget", async () => {
    const slow = tools({}, {}, 400);
    s3.intercept = (_request, _response, recorded) => recorded.method === "HEAD";
    expect(await code(slow.statFile({ path: "x" }))).toBe("FILE_OPERATION_TIMEOUT");
    expect(await code(slow.listFiles({ path: "x", recursive: false, limit: 10, exclude: [] }))).toBe(
      "FILE_OPERATION_TIMEOUT",
    );
    // A missing file is settled by the read and one listing, so only a stalled read or listing can time out.
    s3.intercept = () => true;
    expect(await code(slow.readFile({ path: "x", encoding: "utf8" }))).toBe("FILE_OPERATION_TIMEOUT");
  });

  it("bounds list pages by the plain-text result budget and keeps every entry across pages", async () => {
    for (let index = 0; index < 6; index++) s3.put(`d/${"n".repeat(40)}${index}`, "x");
    const resultBytes = 800;
    const small = tools({ resultBytes });
    const seen: string[] = [];
    let token: string | undefined;
    let pages = 0;
    do {
      const result = await small.listFiles({
        path: "d",
        recursive: false,
        limit: 1000,
        exclude: [],
        ...(token === undefined ? {} : { continuationToken: token }),
      });
      expect(renderedBytes(result)).toBeLessThanOrEqual(resultBytes);
      const entries = result.entries as { path: string }[];
      expect(entries.length).toBeGreaterThan(0);
      expect(entries.length).toBeLessThanOrEqual(3);
      seen.push(...entries.map((entry) => entry.path));
      token = result.continuationToken as string | undefined;
      pages++;
    } while (token !== undefined);
    expect(pages).toBe(2);
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(6);
  });

  it("bounds glob pages by the plain-text result budget and retains every match", async () => {
    for (let index = 0; index < 5; index++) s3.put(`g/${"m".repeat(30)}${index}.ts`, "x");
    const resultBytes = 600;
    const small = tools({ resultBytes });
    const first = await small.glob({ pattern: "*.ts", directory: "g", limit: 1000, exclude: [] });
    expect(renderedBytes(first)).toBeLessThanOrEqual(resultBytes);
    expect((first.paths as string[]).length).toBeGreaterThan(0);
    expect(first.paths).toHaveLength(3);
    // The g/ directory marker is scanned (and skipped) before the three matches.
    expect(first.scannedEntries).toBe(4);
    const found = [...(first.paths as string[])];
    let token = first.continuationToken as string | undefined;
    while (token !== undefined) {
      const next = await small.glob({
        pattern: "*.ts",
        directory: "g",
        limit: 1000,
        exclude: [],
        continuationToken: token,
      });
      expect(renderedBytes(next)).toBeLessThanOrEqual(resultBytes);
      found.push(...(next.paths as string[]));
      token = next.continuationToken as string | undefined;
    }
    expect(found).toEqual(Array.from({ length: 5 }, (_, index) => `/mnt/archil/g/${"m".repeat(30)}${index}.ts`));
  });

  it("shares bounded continuation state between list_files and glob", async () => {
    for (let index = 0; index < 4; index++) s3.put(`c/f${index}`, "x");
    let now = 0;
    const bounded = tools({}, { continuation: { maxTokens: 2, maxBytes: 1 << 20, idleMs: 1000 }, now: () => now });
    const list = await bounded.listFiles({ path: "c", recursive: false, limit: 1, exclude: [] });
    await bounded.glob({ pattern: "*", directory: "c", limit: 1, exclude: [] });
    await bounded.glob({ pattern: "f*", directory: "c", limit: 1, exclude: [] });
    expect(
      await code(
        bounded.listFiles({
          path: "c",
          recursive: false,
          limit: 1,
          exclude: [],
          continuationToken: list.continuationToken as string,
        }),
      ),
    ).toBe("CURSOR_EXPIRED");
    const fresh = await bounded.listFiles({ path: "c", recursive: false, limit: 1, exclude: [] });
    const freshToken = fresh.continuationToken as string;
    expect(
      await code(bounded.glob({ pattern: "*", directory: "c", limit: 1, exclude: [], continuationToken: freshToken })),
    ).toBe("CURSOR_INVALID");
    now = 1000;
    expect(
      await code(
        bounded.listFiles({ path: "c", recursive: false, limit: 1, exclude: [], continuationToken: freshToken }),
      ),
    ).toBe("CURSOR_EXPIRED");
  });
});

describe("read_file line pages", () => {
  const numbered = (count: number, width = 0): string =>
    Array.from({ length: count }, (_, index) => `line ${index + 1}${"x".repeat(width)}\n`).join("");

  it("returns a range of lines with the file's line count and where to continue", async () => {
    s3.put("ten.txt", numbered(10));
    const page = await files.readFile({ path: "ten.txt", encoding: "utf8", offset: 3, limit: 4 });
    expect(page).toMatchObject({
      content: "line 3\nline 4\nline 5\nline 6\n",
      startLine: 3,
      endLine: 6,
      totalLines: 10,
      truncated: true,
      nextOffset: 7,
      sizeBytes: Buffer.byteLength(numbered(10)),
      etag: `etag-${Buffer.byteLength(numbered(10))}`,
    });
    expect(page).not.toHaveProperty("cutLine");
    const last = await files.readFile({ path: "ten.txt", encoding: "utf8", offset: 7, limit: 4, lineNumbers: true });
    expect(last).toMatchObject({
      content: "7\tline 7\n8\tline 8\n9\tline 9\n10\tline 10\n",
      endLine: 10,
      truncated: false,
    });
    expect(last).not.toHaveProperty("nextOffset");
    expect(await files.readFile({ path: "ten.txt", encoding: "utf8", offset: 20 })).toMatchObject({
      content: "",
      startLine: 20,
      endLine: 19,
      totalLines: 10,
      truncated: false,
    });
  });

  it("keeps line endings and counts a final line without a newline", async () => {
    s3.put("crlf.txt", "a\r\nb\r\nc");
    expect(await files.readFile({ path: "crlf.txt", encoding: "utf8", offset: 2 })).toMatchObject({
      content: "b\r\nc",
      totalLines: 3,
      endLine: 3,
    });
    s3.put("empty.txt", "");
    expect(await files.readFile({ path: "empty.txt", encoding: "utf8" })).toMatchObject({
      content: "",
      totalLines: 0,
      endLine: 0,
      truncated: false,
    });
  });

  it("ends a default page within the character budget and pages through the whole file exactly", async () => {
    const text = numbered(1500, 60);
    s3.put("long.txt", text);
    let offset = 1;
    let lineCharOffset = 0;
    let collected = "";
    let pages = 0;
    for (;;) {
      const page = await files.readFile({
        path: "long.txt",
        encoding: "utf8",
        offset,
        ...(lineCharOffset === 0 ? {} : { lineCharOffset }),
      });
      expect(renderedBytes(page)).toBeLessThanOrEqual(DEFAULT_LIMITS.resultBytes);
      collected += page.content as string;
      pages++;
      if (page.truncated !== true) break;
      offset = page.nextOffset as number;
      lineCharOffset = (page.nextLineCharOffset as number | undefined) ?? 0;
    }
    expect(pages).toBeGreaterThan(2);
    expect(collected).toBe(text);
  });

  it("counts raw UTF-8 bytes against the plain-text result budget", async () => {
    s3.put("quotes.txt", `${'"'.repeat(40)}\n`.repeat(1000));
    const page = await files.readFile({ path: "quotes.txt", encoding: "utf8" });
    expect(renderedBytes(page)).toBeLessThanOrEqual(DEFAULT_LIMITS.resultBytes);
    expect(page.truncated).toBe(true);
  });

  it("returns a line longer than the result budget in lossless character segments", async () => {
    const longLine = `${"m".repeat(100_000)}\n`;
    s3.put("minified.js", `${longLine}next\n`);
    let offset = 1;
    let lineCharOffset = 0;
    let collected = "";
    let pages = 0;
    for (;;) {
      const page = await files.readFile({
        path: "minified.js",
        encoding: "utf8",
        offset,
        ...(lineCharOffset === 0 ? {} : { lineCharOffset }),
      });
      expect(renderedBytes(page)).toBeLessThanOrEqual(DEFAULT_LIMITS.resultBytes);
      collected += page.content as string;
      pages++;
      if (page.truncated !== true) break;
      if (page.cutLine === page.startLine) {
        expect(page.nextOffset).toBe(page.startLine);
        expect(typeof page.nextLineCharOffset).toBe("number");
        offset = page.nextOffset as number;
        lineCharOffset = page.nextLineCharOffset as number;
      } else {
        offset = page.nextOffset as number;
        lineCharOffset = 0;
      }
    }
    expect(pages).toBeGreaterThan(1);
    expect(collected).toBe(`${longLine}next\n`);
  });

  it("pages base64 content losslessly within the result budget and detects a changed file", async () => {
    const bytes = Buffer.alloc(40_000);
    for (let index = 0; index < bytes.length; index++) bytes[index] = index % 251;
    s3.put("bin.dat", bytes);
    const resultBytes = 4096;
    const small = tools({ resultBytes });
    let content = "";
    let token: string | undefined;
    let pages = 0;
    do {
      const page = await small.readFile({
        path: "bin.dat",
        encoding: "base64",
        ...(token === undefined ? {} : { continuationToken: token }),
      });
      expect(renderedBytes(page)).toBeLessThanOrEqual(resultBytes);
      expect(page.sizeBytes).toBe(bytes.length);
      content += page.content as string;
      token = page.continuationToken as string | undefined;
      expect(page.truncated).toBe(token !== undefined);
      pages++;
    } while (token !== undefined);
    expect(pages).toBeGreaterThan(1);
    expect(content).toBe(bytes.toString("base64"));

    const first = await small.readFile({ path: "bin.dat", encoding: "base64" });
    s3.put("bin.dat", Buffer.from("changed"));
    expect(
      await code(
        small.readFile({
          path: "bin.dat",
          encoding: "base64",
          continuationToken: first.continuationToken as string,
        }),
      ),
    ).toBe("FILE_CHANGED");
  });

  it("reads lines from a file beyond the whole-file limit without reading all of it", async () => {
    s3.put("big.log", numbered(200_000));
    expect(Buffer.byteLength(numbered(200_000))).toBeGreaterThan(DEFAULT_LIMITS.fileBytes);
    const page = await files.readFile({ path: "big.log", encoding: "utf8", offset: 5, limit: 2 });
    expect(page).toMatchObject({ content: "line 5\nline 6\n", totalLines: null, truncated: true, nextOffset: 7 });
    expect(page.sizeBytes).toBe(Buffer.byteLength(numbered(200_000)));
  });

  it("refuses a page that starts beyond the scan limit", { timeout: 30_000 }, async () => {
    s3.put("huge.bin", Buffer.concat([Buffer.alloc(TEXT_SCAN_BYTES + (1 << 20), 0x61), Buffer.from("\ntail\n")]));
    expect(await code(files.readFile({ path: "huge.bin", encoding: "utf8", offset: 2 }))).toBe("FILE_TOO_LARGE");
  });

  it("decodes only the lines it returns, strictly", async () => {
    s3.put("mixed.txt", Buffer.concat([Buffer.from("ok\n"), Buffer.from([0xff, 0x0a]), Buffer.from("fine\n")]));
    expect(await files.readFile({ path: "mixed.txt", encoding: "utf8", limit: 1 })).toMatchObject({
      content: "ok\n",
      totalLines: 3,
    });
    const error = await files.readFile({ path: "mixed.txt", encoding: "utf8" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe("INVALID_ENCODING");
    expect((error as DomainError).message).toContain("Line 2");
  });
});

describe("edit_file", () => {
  const md5 = (text: string): string => createHash("md5").update(text).digest("hex");
  const edit = (
    path: string,
    edits: { oldText: string; newText: string; replaceAll?: boolean }[],
    extra: { expectedEtag?: string; mode?: number } = {},
  ) =>
    files.editFile({
      path,
      edits: edits.map((one) => ({ replaceAll: false, ...one })),
      ...(extra.mode === undefined ? {} : { mode: extra.mode }),
      ...(extra.expectedEtag === undefined ? {} : { expectedEtag: extra.expectedEtag }),
    });

  it("keeps a script executable and writes any other file as 0644 when no mode is given", async () => {
    s3.put("run.sh", "#!/bin/sh\necho one\n");
    s3.put("notes.txt", "one\n");
    expect(await edit("run.sh", [{ oldText: "one", newText: "two" }])).toMatchObject({ mode: 493 });
    expect(await edit("notes.txt", [{ oldText: "one", newText: "two" }])).toMatchObject({ mode: 420 });
    // The first line is judged after the edit, and an explicit mode always wins.
    expect(await edit("notes.txt", [{ oldText: "two", newText: "#!/bin/sh\ntwo" }])).toMatchObject({ mode: 493 });
    expect(await edit("run.sh", [{ oldText: "two", newText: "three" }], { mode: 384 })).toMatchObject({ mode: 384 });
  });

  it("replaces exact text in place and reports the new ETag and changed lines", async () => {
    s3.put("src/app.ts", "const a = 1;\nconst b = 2;\nconst c = 3;\n", "755");
    const result = await edit("src/app.ts", [{ oldText: "const b = 2;", newText: "const b = 20;\nconst d = 4;" }]);
    expect(result).toEqual({
      resultKind: "file",
      path: "/mnt/archil/src/app.ts",
      sizeBytes: 53,
      mode: 420,
      etag: "etag-53",
      replacements: 1,
      changedLines: [[2, 3]],
    });
    expect(s3.objects.get("src/app.ts")?.body.toString()).toBe(
      "const a = 1;\nconst b = 20;\nconst d = 4;\nconst c = 3;\n",
    );
    // The object API cannot report the old mode, so the requested one is written.
    expect(s3.objects.get("src/app.ts")?.mode).toBe("644");
    await edit("src/app.ts", [{ oldText: "const a", newText: "let a" }], { mode: 493 });
    expect(s3.objects.get("src/app.ts")?.mode).toBe("755");
    expect(s3.requestsFor("PUT").every((request) => request.headers["if-match"] === undefined)).toBe(true);
  });

  it("applies edits in order, all or nothing", async () => {
    s3.put("f.txt", "one\ntwo\nthree\n");
    expect(
      await edit("f.txt", [
        { oldText: "one", newText: "uno" },
        { oldText: "uno\ntwo", newText: "uno\ndos" },
      ]),
    ).toMatchObject({ replacements: 2, changedLines: [[1, 2]] });
    expect(s3.objects.get("f.txt")?.body.toString()).toBe("uno\ndos\nthree\n");
    const puts = s3.requestsFor("PUT").length;
    expect(
      await code(
        edit("f.txt", [
          { oldText: "three", newText: "tres" },
          { oldText: "missing", newText: "x" },
        ]),
      ),
    ).toBe("EDIT_NO_MATCH");
    expect(s3.requestsFor("PUT")).toHaveLength(puts);
    expect(s3.objects.get("f.txt")?.body.toString()).toBe("uno\ndos\nthree\n");
  });

  it("requires a unique match unless replaceAll is set", async () => {
    s3.put("dup.txt", "x = 1\ny = 2\nx = 1\n");
    const error = await edit("dup.txt", [{ oldText: "x = 1", newText: "x = 9" }]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe("EDIT_AMBIGUOUS");
    expect((error as DomainError).result()).toMatchObject({ editIndex: 0, matchCount: 2, matchLines: [1, 3] });
    expect(await edit("dup.txt", [{ oldText: "x = 1", newText: "x = 9", replaceAll: true }])).toMatchObject({
      replacements: 2,
      changedLines: [
        [1, 1],
        [3, 3],
      ],
    });
  });

  it("quotes the nearest lines and names whitespace and line-ending differences on a miss", async () => {
    s3.put("py.py", "def main():\n    print('hi')\n    return 0\n");
    const error = (await edit("py.py", [{ oldText: "  print('hi')\n  return 0", newText: "" }]).catch(
      (caught: unknown) => caught,
    )) as DomainError;
    expect(error.code).toBe("EDIT_NO_MATCH");
    expect(error.message).toContain("Line 2 matches its first nonblank line except for whitespace");
    expect(error.result()).toMatchObject({
      editIndex: 0,
      nearestLines: "1\tdef main():\n2\t    print('hi')\n3\t    return 0\n4\t",
    });
    s3.put("win.txt", "alpha\r\nbeta\r\n");
    const crlf = (await edit("win.txt", [{ oldText: "alpha\nbeta", newText: "x" }]).catch(
      (caught: unknown) => caught,
    )) as DomainError;
    expect(crlf.message).toContain("CRLF");
    const far = (await edit("win.txt", [{ oldText: "zzzzzzzzzz", newText: "x" }]).catch(
      (caught: unknown) => caught,
    )) as DomainError;
    expect(far.result()).toMatchObject({ nearestLines: null });
  });

  it("states that nothing was written once across message and recovery", async () => {
    const phases = (error: DomainError): void => {
      expect(error.message).toContain("Nothing was written.");
      expect(error.message).not.toContain("Nothing was written. Nothing was written.");
      expect(error.recovery).not.toContain("Nothing was written.");
    };
    s3.put("dup.txt", "x = 1\ny = 2\nx = 1\n");
    const ambiguous = (await edit("dup.txt", [{ oldText: "x = 1", newText: "x = 9" }]).catch(
      (caught: unknown) => caught,
    )) as DomainError;
    expect(ambiguous.code).toBe("EDIT_AMBIGUOUS");
    phases(ambiguous);
    const noMatch = (await edit("dup.txt", [{ oldText: "missing", newText: "x" }]).catch(
      (caught: unknown) => caught,
    )) as DomainError;
    expect(noMatch.code).toBe("EDIT_NO_MATCH");
    phases(noMatch);
    const changed = (await edit("dup.txt", [{ oldText: "y = 2", newText: "y = 3" }], {
      expectedEtag: md5("different"),
    }).catch((caught: unknown) => caught)) as DomainError;
    expect(changed.code).toBe("FILE_CHANGED");
    phases(changed);
  });

  it("keeps the file's bytes outside the edit, including CRLF and a byte-order mark", async () => {
    s3.put("bom.txt", "﻿a\r\nb\r\n");
    await edit("bom.txt", [{ oldText: "b", newText: "c" }]);
    expect([...(s3.objects.get("bom.txt")?.body ?? [])]).toEqual([...Buffer.from("﻿a\r\nc\r\n")]);
  });

  it("accepts an expectedEtag that matches both the current ETag and the content MD5", async () => {
    const etag = md5("abc");
    s3.put("e.txt", "abc", null, etag);
    const result = await edit("e.txt", [{ oldText: "b", newText: "B" }], { expectedEtag: `"${etag}"` });
    expect(result).toMatchObject({ path: "/mnt/archil/e.txt", replacements: 1 });
    expect(s3.objects.get("e.txt")?.body.toString()).toBe("aBc");
  });

  it("refuses an edit when a mount-side write left the ETag stale", async () => {
    const stale = md5("abc");
    s3.put("e.txt", "abc", null, stale);
    // An in-place write through the mount changes the content but not the ETag.
    const object = s3.objects.get("e.txt");
    if (object === undefined) throw new Error("missing test object");
    object.body = Buffer.from("abcd");
    const error = (await edit("e.txt", [{ oldText: "abcd", newText: "x" }], { expectedEtag: stale }).catch(
      (caught: unknown) => caught,
    )) as DomainError;
    expect(error).toBeInstanceOf(DomainError);
    expect(error.code).toBe("FILE_CHANGED");
    expect(error.message).toContain("MD5");
    expect(error.result()).toMatchObject({ etag: stale, contentMd5: md5("abcd") });
    expect(s3.requestsFor("PUT")).toEqual([]);
    expect(object.body.toString()).toBe("abcd");
  });

  it("refuses a mismatched expectedEtag without writing", async () => {
    const etag = md5("abc");
    s3.put("e.txt", "abc", null, etag);
    const error = (await edit("e.txt", [{ oldText: "a", newText: "aa" }], { expectedEtag: md5("other") }).catch(
      (caught: unknown) => caught,
    )) as DomainError;
    expect(error).toBeInstanceOf(DomainError);
    expect(error.code).toBe("FILE_CHANGED");
    expect(error.result()).toMatchObject({ etag });
    expect(s3.requestsFor("PUT")).toEqual([]);
    expect(s3.objects.get("e.txt")?.body.toString()).toBe("abc");
  });

  it("fails closed when the ETag is not an MD5 content hash", async () => {
    s3.put("e.txt", "abc", null, "opaque-etag");
    const error = (await edit("e.txt", [{ oldText: "a", newText: "aa" }], { expectedEtag: '"opaque-etag"' }).catch(
      (caught: unknown) => caught,
    )) as DomainError;
    expect(error).toBeInstanceOf(DomainError);
    expect(error.code).toBe("PROVIDER_REJECTED");
    expect(error.message).toContain("not an MD5 content hash");
    expect(s3.requestsFor("PUT")).toEqual([]);
    expect(s3.objects.get("e.txt")?.body.toString()).toBe("abc");
  });

  it("resends an edit once when a failed write left the file unchanged", async () => {
    s3.put("f.txt", "one\n");
    let failures = 0;
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "PUT" || failures > 0) return false;
      failures++;
      response.writeHead(503, { "content-type": "application/xml", "retry-after": "0" });
      response.end("<Error><Code>SlowDown</Code><Message>busy</Message></Error>");
      return true;
    };
    const result = await edit("f.txt", [{ oldText: "one", newText: "two" }]);
    expect(result).toMatchObject({ etag: "etag-4" });
    expect(s3.objects.get("f.txt")?.body.toString()).toBe("two\n");
    expect(s3.requestsFor("PUT")).toHaveLength(2);
    // One read before the edit and one verification read after the failed PUT.
    expect(s3.requestsFor("GET")).toHaveLength(2);
  });

  it("does not resend an edit when the file changed while the write failed", async () => {
    s3.put("f.txt", "one\n");
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "PUT") return false;
      s3.put("f.txt", "other\n");
      response.writeHead(503, { "content-type": "application/xml" });
      response.end("<Error><Code>InternalError</Code><Message>failed</Message></Error>");
      return true;
    };
    const error = (await edit("f.txt", [{ oldText: "one", newText: "two" }]).catch(
      (caught: unknown) => caught,
    )) as DomainError;
    expect(error).toBeInstanceOf(DomainError);
    expect(error.code).toBe("OUTCOME_UNKNOWN");
    expect(s3.requestsFor("PUT")).toHaveLength(1);
    expect(s3.objects.get("f.txt")?.body.toString()).toBe("other\n");
  });

  it("refuses missing, directory, reserved, binary and oversized targets", async () => {
    s3.mkdir("dir");
    s3.put("bin", Buffer.from([0xff, 0x00]));
    s3.put("near-limit.txt", `b${"a".repeat(DEFAULT_LIMITS.fileBytes - 2)}`);
    const one = [{ oldText: "a", newText: "b" }];
    expect(await code(edit("missing.txt", one))).toBe("NOT_FOUND");
    expect(await code(edit("dir", one))).toBe("IS_DIRECTORY");
    expect(await code(edit("dir/", one))).toBe("IS_DIRECTORY");
    expect(await code(edit(".archil/x", one))).toBe("RESERVED_PATH");
    expect(await code(edit("bin", one))).toBe("INVALID_ENCODING");
    expect(await code(edit("near-limit.txt", [{ oldText: "b", newText: "bbbb" }]))).toBe("FILE_TOO_LARGE");
    expect(s3.requestsFor("PUT")).toEqual([]);
  });
});

describe("exclusions", () => {
  const DEFAULT = [".git", "node_modules"];
  const keys = [
    "app/.git/HEAD",
    "app/index.js",
    "app/node_modules.txt",
    "app/node_modules/dep/index.js",
    "app/node_modules/dep/node_modules/inner/x.js",
    "app/node_modules0/kept.js",
    "app/packages/a/node_modules/b/c.js",
    "app/packages/a/src/a.js",
    "app/packages/b/src/b.js",
    "app/src/main.js",
    "app/zz.js",
  ];
  beforeEach(() => {
    for (const key of keys) s3.put(key, "x");
  });

  async function walkList(
    exclude: string[],
    limit: number,
  ): Promise<{ paths: string[]; excluded: string[]; pages: number }> {
    const paths: string[] = [];
    const excluded: string[] = [];
    let token: string | undefined;
    let pages = 0;
    do {
      const page = await files.listFiles({
        path: "app",
        recursive: true,
        limit,
        exclude,
        ...(token === undefined ? {} : { continuationToken: token }),
      });
      paths.push(...(page.entries as { path: string }[]).map((entry) => entry.path));
      excluded.push(...((page.excluded as { directories: string[] } | undefined)?.directories ?? []));
      token = page.continuationToken as string | undefined;
      pages++;
    } while (token !== undefined);
    return { paths, excluded, pages };
  }

  const kept = [
    "app/index.js",
    "app/node_modules.txt",
    "app/node_modules0/kept.js",
    "app/packages/a/src/a.js",
    "app/packages/b/src/b.js",
    "app/src/main.js",
    "app/zz.js",
  ].map((key) => `/mnt/archil/${key}`);

  it("leaves excluded subtrees out of a recursive listing, in key order, and says so", async () => {
    const result = await files.listFiles({ path: "app", recursive: true, limit: 200, exclude: DEFAULT });
    expect((result.entries as { path: string }[]).map((entry) => entry.path)).toEqual(kept);
    expect(result.excluded).toEqual({
      count: 3,
      directories: ["/mnt/archil/app/.git", "/mnt/archil/app/node_modules", "/mnt/archil/app/packages/a/node_modules"],
    });
    const everything = await files.listFiles({ path: "app", recursive: true, limit: 200, exclude: [] });
    expect((everything.entries as unknown[]).length).toBe(keys.length);
    expect(everything).not.toHaveProperty("excluded");
  });

  it("keeps the same entries and order across pages of any size", async () => {
    for (const limit of [1, 2, 3]) {
      const walked = await walkList(DEFAULT, limit);
      expect(walked.paths).toEqual(kept);
      expect(new Set(walked.excluded)).toEqual(
        new Set(["/mnt/archil/app/.git", "/mnt/archil/app/node_modules", "/mnt/archil/app/packages/a/node_modules"]),
      );
    }
  });

  it("does not list inside an excluded subtree once it is met", async () => {
    for (let index = 0; index < 50; index++) s3.put(`app/node_modules/many/f${String(index).padStart(3, "0")}`, "x");
    // Small provider pages, so the scan would page into node_modules if it did not skip it.
    s3.intercept = (_request, _response, recorded) => {
      if (recorded.method === "GET" && recorded.query.get("list-type") === "2") recorded.query.set("max-keys", "5");
      return false;
    };
    const small = tools({}, {});
    const before = s3.requestsFor("GET").length;
    const result = await small.listFiles({ path: "app", recursive: true, limit: 200, exclude: DEFAULT });
    expect((result.entries as { path: string }[]).map((entry) => entry.path)).toEqual(kept);
    const listings = s3.requestsFor("GET").slice(before);
    expect(listings.length).toBeLessThan(12);
    // No request resumes a flat listing inside node_modules.
    for (const request of listings) {
      const token = request.query.get("continuation-token");
      if (token !== null) expect(Buffer.from(token, "base64url").toString()).not.toMatch(/node_modules\/./u);
      expect(request.query.get("prefix") ?? "").not.toMatch(/node_modules\/./u);
    }
  });

  it("applies exclusions to glob below the pattern's literal directories", async () => {
    const all = await files.glob({ pattern: "**/*.js", directory: "app", limit: 200, exclude: DEFAULT });
    expect(all.paths).toEqual(kept.filter((path) => path.endsWith(".js")));
    expect((all.excluded as { count: number }).count).toBe(3);
    const literal = await files.glob({
      pattern: "node_modules/dep/**/*.js",
      directory: "app",
      limit: 200,
      exclude: DEFAULT,
    });
    // The named node_modules is searched; the one nested inside it is still excluded.
    expect(literal.paths).toEqual(["/mnt/archil/app/node_modules/dep/index.js"]);
    expect(literal.excluded).toEqual({ count: 1, directories: ["/mnt/archil/app/node_modules/dep/node_modules"] });
    const patterned = await files.glob({ pattern: "**/*.js", directory: "app", limit: 200, exclude: ["package?"] });
    expect(patterned.paths).not.toContain("/mnt/archil/app/packages/a/src/a.js");
    expect(patterned.paths).toContain("/mnt/archil/app/node_modules/dep/index.js");
  });

  it("binds continuation tokens to the exclusion list and rejects path-like names", async () => {
    const first = await files.listFiles({ path: "app", recursive: true, limit: 1, exclude: DEFAULT });
    expect(
      await code(
        files.listFiles({
          path: "app",
          recursive: true,
          limit: 1,
          exclude: [],
          continuationToken: first.continuationToken as string,
        }),
      ),
    ).toBe("CURSOR_INVALID");
    expect(await code(files.listFiles({ path: "app", recursive: true, limit: 1, exclude: ["a/b"] }))).toBe(
      "INVALID_ARGUMENT",
    );
    expect(await code(files.glob({ pattern: "*", directory: "app", limit: 1, exclude: [".."] }))).toBe(
      "INVALID_ARGUMENT",
    );
  });

  it("lists excluded directories in an immediate listing", async () => {
    const result = await files.listFiles({ path: "app", recursive: false, limit: 200, exclude: DEFAULT });
    expect((result.entries as { path: string }[]).map((entry) => entry.path)).toContain("/mnt/archil/app/node_modules");
    expect(result).not.toHaveProperty("excluded");
  });

  it("omits etag from listing entries", async () => {
    const result = await files.listFiles({ path: "app", recursive: true, limit: 1, exclude: [] });
    expect(Object.keys((result.entries as object[])[0] ?? {})).toEqual(["path", "kind", "sizeBytes", "lastModified"]);
  });
});

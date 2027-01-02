/**
 * Exercises the native file tools other than delete_files (delete.test.ts) against an in-memory fake S3 object API,
 * covering path policy, line pages, edits, exclusions, paging budgets, conflicts and encoding.
 *
 * @summary Unit tests for the native file tools
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CheckoutHolder } from "../src/checkout.js";
import { DEFAULT_LIMITS, type Limits } from "../src/config.js";
import { buildInputSchemas } from "../src/contracts.js";
import { DomainError, ERROR_DETAIL_BYTES } from "../src/errors.js";
import { decodeContent, type FileToolOptions, FileTools, TEXT_SCAN_BYTES } from "../src/files.js";
import { ObjectClient } from "../src/object-client.js";
import { renderResult } from "../src/response-text.js";
import { resultBytes as renderedBytes } from "../src/result-budget.js";
import { TokenCodec } from "../src/tokens.js";
import { FakeS3 } from "./helpers/fake-s3.js";
import { SilentLogger } from "./support/fakes.js";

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
      contentMd5: createHash("md5").update("\uFEFFhé\n").digest("hex"),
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
      contentMd5: createHash("md5").update("Build completed.\n").digest("hex"),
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
  });
});

describe("paths through symbolic links", () => {
  async function errorOf(promise: Promise<unknown>): Promise<DomainError> {
    const caught = await promise.catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(DomainError);
    return caught as DomainError;
  }

  it("names a symlinked ancestor with SYMLINK_NOT_FOLLOWED for every file tool", async () => {
    s3.special.add("repo/.agents/skills");
    const path = "repo/.agents/skills/name/SKILL.md";
    for (const error of [
      await errorOf(files.readFile({ path, encoding: "utf8" })),
      await errorOf(files.readFile({ path, encoding: "utf8", from: "end" })),
      await errorOf(files.readFile({ path, encoding: "base64" })),
      await errorOf(files.editFile({ path, edits: [{ oldText: "a", newText: "b", replaceAll: false }] })),
      await errorOf(files.statFile({ path })),
    ]) {
      expect(error.code).toBe("SYMLINK_NOT_FOLLOWED");
      expect(error.message).toBe(
        "/mnt/archil/repo/.agents/skills is a symbolic link in the path to /mnt/archil/repo/.agents/skills/name/SKILL.md; the object API cannot read where it points, and the file tools do not follow links.",
      );
      expect(error.recovery).toBe("Use the path the link points to; run readlink in exec_command to learn it.");
    }
    expect(s3.requestsFor("PUT")).toEqual([]);
  });

  it("names a link used as a listing, glob or grep root, or as a directory above one", async () => {
    s3.special.add("linkdir");
    s3.put("real/a.txt", "a");
    for (const directory of ["linkdir", "linkdir/sub"]) {
      for (const error of [
        await errorOf(files.listFiles({ path: directory, recursive: false, limit: 10, exclude: [] })),
        await errorOf(files.listFiles({ path: directory, recursive: true, limit: 10, exclude: [] })),
        await errorOf(files.glob({ pattern: "**", directory, limit: 10, exclude: [] })),
        await errorOf(files.grep({ pattern: "a", regex: false, ignoreCase: false, directory, exclude: [], limit: 10 })),
        await errorOf(files.readFile({ path: `${directory}/`, encoding: "utf8" })),
      ]) {
        expect(error.code, directory).toBe("SYMLINK_NOT_FOLLOWED");
        expect(error.message, directory).toContain("/mnt/archil/linkdir is a symbolic link");
        expect(error.recovery).toContain("readlink");
      }
    }
  });

  it("keeps UNSUPPORTED_FILE_TYPE for reading the link itself, worded for links and special files", async () => {
    s3.special.add("link");
    for (const error of [
      await errorOf(files.readFile({ path: "link", encoding: "utf8" })),
      await errorOf(files.readFile({ path: "link", encoding: "utf8", from: "end" })),
    ]) {
      expect(error.code).toBe("UNSUPPORTED_FILE_TYPE");
      expect(error.message).toContain("a symbolic link or special file, which the object API cannot read");
    }
  });

  it("reports a link or special file as kind special from stat_file", async () => {
    s3.special.add("dir/fifo");
    s3.put("dir/other", "x");
    expect(await files.statFile({ path: "dir/fifo" })).toEqual({
      resultKind: "file",
      path: "/mnt/archil/dir/fifo",
      kind: "special",
      sizeBytes: null,
      etag: null,
      lastModified: "2026-12-09T01:21:33.000Z",
    });
    expect((await errorOf(files.statFile({ path: "dir/fifo/" }))).code).toBe("SYMLINK_NOT_FOLLOWED");
  });

  it("marks links and special files in listings and glob, and keeps an empty regular file a file", async () => {
    s3.put("tree/empty.txt", "");
    s3.put("tree/full.txt", "abc");
    s3.special.add("tree/link");
    s3.special.add("tree/sub/fifo");
    const immediate = await files.listFiles({ path: "tree", recursive: false, limit: 100, exclude: [] });
    expect(immediate.entries).toEqual([
      { path: "/mnt/archil/tree/empty.txt", kind: "file", sizeBytes: 0, lastModified: "2026-12-09T01:21:33.000Z" },
      { path: "/mnt/archil/tree/full.txt", kind: "file", sizeBytes: 3, lastModified: "2026-12-09T01:21:33.000Z" },
      { path: "/mnt/archil/tree/link", kind: "special", sizeBytes: null, lastModified: "2026-12-09T01:21:33.000Z" },
      { path: "/mnt/archil/tree/sub", kind: "directory", sizeBytes: null, lastModified: null },
    ]);
    const recursive = await files.listFiles({ path: "tree", recursive: true, limit: 100, exclude: [] });
    expect((recursive.entries as { path: string; kind: string }[]).map((entry) => [entry.path, entry.kind])).toEqual([
      ["/mnt/archil/tree/empty.txt", "file"],
      ["/mnt/archil/tree/full.txt", "file"],
      ["/mnt/archil/tree/link", "special"],
      ["/mnt/archil/tree/sub/fifo", "special"],
    ]);
    const matched = await files.glob({ pattern: "**", directory: "tree", limit: 100, exclude: [] });
    expect(matched.paths).toEqual([
      "/mnt/archil/tree/empty.txt",
      "/mnt/archil/tree/full.txt",
      "/mnt/archil/tree/link",
      "/mnt/archil/tree/sub/fifo",
    ]);
    expect(matched.special).toEqual(["/mnt/archil/tree/link", "/mnt/archil/tree/sub/fifo"]);
    // Only 0-byte entries are probed.
    expect(s3.requestsFor("HEAD").map((entry) => entry.path)).not.toContain("/dsk-test/tree/full.txt");
    const plain = await files.glob({ pattern: "*.txt", directory: "tree", limit: 100, exclude: [] });
    expect(plain).not.toHaveProperty("special");
  });

  it("ends a page before the first 0-byte entry it has no probe left for", async () => {
    for (let index = 0; index < 70; index++) s3.special.add(`many/l${String(index).padStart(2, "0")}`);
    s3.put("many/zz.txt", "x");
    for (const recursive of [false, true]) {
      const first = await files.listFiles({ path: "many", recursive, limit: 200, exclude: [] });
      expect(first.entries, String(recursive)).toHaveLength(64);
      expect(first.continuationToken).toEqual(expect.any(String));
      const rest = await files.listFiles({
        path: "many",
        recursive,
        limit: 200,
        exclude: [],
        continuationToken: first.continuationToken as string,
      });
      expect((rest.entries as { kind: string }[]).map((entry) => entry.kind)).toEqual([
        ...Array.from({ length: 6 }, () => "special"),
        "file",
      ]);
      expect(rest).not.toHaveProperty("continuationToken");
    }
    const globbed = await files.glob({ pattern: "*", directory: "many", limit: 200, exclude: [] });
    expect(globbed.paths).toHaveLength(64);
    expect(globbed.special).toHaveLength(64);
    expect(globbed.continuationToken).toEqual(expect.any(String));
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
      contentMd5: md5("const a = 1;\nconst b = 20;\nconst d = 4;\nconst c = 3;\n"),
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

  it("refuses an edit when a mount-side write changed the content under a stale ETag", async () => {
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
    expect(error.message).toContain("Content MD5");
    expect(error.result()).toMatchObject({ contentMd5: md5("abcd"), sizeBytes: 4 });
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
    expect(error.result()).toMatchObject({ contentMd5: etag });
    expect(s3.requestsFor("PUT")).toEqual([]);
    expect(s3.objects.get("e.txt")?.body.toString()).toBe("abc");
  });

  it("refuses an expectedEtag that is not a content MD5 before reading or writing", async () => {
    s3.put("e.txt", "abc", null, "opaque-etag");
    const error = (await edit("e.txt", [{ oldText: "a", newText: "aa" }], { expectedEtag: '"opaque-etag"' }).catch(
      (caught: unknown) => caught,
    )) as DomainError;
    expect(error).toBeInstanceOf(DomainError);
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(error.message).toContain("content MD5");
    expect(s3.requestsFor("GET")).toEqual([]);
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

describe("content-MD5 write guard", () => {
  const md5 = (text: string | Buffer): string => createHash("md5").update(text).digest("hex");
  const write = (path: string, content: string, expectedEtag?: string) =>
    files.writeFile({
      path,
      content,
      encoding: "utf8",
      mode: 420,
      ...(expectedEtag === undefined ? {} : { expectedEtag }),
    });
  const edit = (path: string, oldText: string, newText: string, expectedEtag?: string) =>
    files.editFile({
      path,
      edits: [{ oldText, newText, replaceAll: false }],
      ...(expectedEtag === undefined ? {} : { expectedEtag }),
    });
  const refusal = async (promise: Promise<unknown>): Promise<DomainError> => {
    const caught = await promise.catch((error: unknown) => error);
    if (!(caught instanceof DomainError)) throw new Error(`expected a DomainError, got ${String(caught)}`);
    return caught;
  };

  it("accepts the Content MD5 read_file reported after a mount write left the ETag stale", async () => {
    s3.put("g.txt", "abc", null, md5("abc"));
    const object = s3.objects.get("g.txt");
    if (object === undefined) throw new Error("missing test object");
    object.body = Buffer.from("abcd");
    const read = await files.readFile({ path: "g.txt", encoding: "utf8" });
    expect(read).toMatchObject({ etag: md5("abc"), contentMd5: md5("abcd") });
    await write("g.txt", "next", String(read.contentMd5));
    expect(s3.objects.get("g.txt")?.body.toString()).toBe("next");
    s3.put("h.txt", "abc", null, md5("abc"));
    (s3.objects.get("h.txt") as { body: Buffer }).body = Buffer.from("abcd");
    expect(await edit("h.txt", "abcd", "x", md5("abcd"))).toMatchObject({ replacements: 1 });
  });

  it("accepts a file whose ETag is not an MD5, quoted or in upper case", async () => {
    s3.put("m.txt", "mount", null, "opaque-etag-1");
    await write("m.txt", "object", `"${md5("mount").toUpperCase()}"`);
    expect(s3.objects.get("m.txt")?.body.toString()).toBe("object");
    s3.put("n.txt", "mount", null, "opaque-etag-2");
    expect(await edit("n.txt", "mount", "edited", md5("mount"))).toMatchObject({ replacements: 1 });
  });

  it("refuses any content change with FILE_CHANGED carrying the value to pass, writing nothing", async () => {
    s3.put("c.txt", "theirs\n");
    // Each call starts only when awaited: a refusal started early would reject unobserved while the other runs.
    for (const attempt of [
      () => write("c.txt", "mine", md5("ours\n")),
      () => edit("c.txt", "theirs", "mine", md5("ours\n")),
    ]) {
      const error = await refusal(attempt());
      expect(error.code).toBe("FILE_CHANGED");
      expect(error.result()).toMatchObject({ contentMd5: md5("theirs\n"), sizeBytes: 7 });
      expect(error.recovery).toContain("expectedEtag");
      expect(error.recovery).not.toContain("without expectedEtag");
      expect(error.message).not.toContain("without expectedEtag");
    }
    expect(s3.requestsFor("PUT")).toEqual([]);
    expect(s3.objects.get("c.txt")?.body.toString()).toBe("theirs\n");
  });

  it("refuses a guarded write to a file that no longer exists, for both tools", async () => {
    for (const attempt of [() => write("gone.txt", "x", md5("x")), () => edit("gone.txt", "x", "y", md5("x"))]) {
      const error = await refusal(attempt());
      expect(error.code).toBe("FILE_CHANGED");
      expect(error.message).toContain("no longer exists");
      expect(error.recovery).not.toContain("without expectedEtag");
    }
    expect(s3.requestsFor("PUT")).toEqual([]);
    // Unguarded, a missing file is still NOT_FOUND for an edit and a new file for a write.
    expect(await code(edit("gone.txt", "x", "y"))).toBe("NOT_FOUND");
    s3.mkdir("dir");
    expect(await code(write("dir", "x", md5("x")))).toBe("IS_DIRECTORY");
  });

  it("refuses a guarded write over a file larger than the write limit before sending anything", async () => {
    files = tools({ fileBytes: 16 });
    s3.put("big.txt", "x".repeat(17));
    expect(await code(write("big.txt", "small", md5("x".repeat(17))))).toBe("FILE_TOO_LARGE");
    expect(s3.requestsFor("PUT")).toEqual([]);
  });

  it("refuses a value that is not an MD5 as INVALID_ARGUMENT without revealing the content's", async () => {
    s3.put("v.txt", "abc");
    for (const value of ["etag-3", "abc", `${md5("abc")}0`, `"${md5("abc").slice(1)}"`]) {
      const error = await refusal(write("v.txt", "x", value));
      expect(error.code, value).toBe("INVALID_ARGUMENT");
      expect(error.recovery).toContain("Content MD5");
      expect(`${error.message} ${error.recovery}`).not.toContain(md5("abc"));
    }
    expect(s3.requestsFor("PUT")).toEqual([]);
  });

  it("accepts a guarded write of the bytes the file already holds", async () => {
    s3.put("same.txt", "same");
    expect(await write("same.txt", "same", md5("same"))).toMatchObject({ contentMd5: md5("same") });
  });

  it("reports contentMd5 on write and edit results, so a chain of writes needs no re-read", async () => {
    const written = await write("chain.txt", "one\n");
    expect(written).toMatchObject({ contentMd5: md5("one\n") });
    const edited = await edit("chain.txt", "one", "two", String(written.contentMd5));
    expect(edited).toMatchObject({ contentMd5: md5("two\n") });
    expect(await write("chain.txt", "three\n", String(edited.contentMd5))).toMatchObject({
      contentMd5: md5("three\n"),
    });
  });

  it("reports contentMd5 only for reads that saw the whole file", async () => {
    s3.put("whole.txt", "a\nb\nc\n");
    expect(await files.readFile({ path: "whole.txt", encoding: "utf8" })).toMatchObject({
      contentMd5: md5("a\nb\nc\n"),
    });
    // A page of lines from a file read whole still reports the whole file's MD5.
    expect(await files.readFile({ path: "whole.txt", encoding: "utf8", limit: 1 })).toMatchObject({
      contentMd5: md5("a\nb\nc\n"),
    });
    expect(await files.readFile({ path: "whole.txt", encoding: "utf8", from: "end" })).toMatchObject({
      contentMd5: md5("a\nb\nc\n"),
    });
    s3.put("small.bin", Buffer.from([0, 1, 2]));
    expect(await files.readFile({ path: "small.bin", encoding: "base64" })).toMatchObject({
      contentMd5: md5(Buffer.from([0, 1, 2])),
    });
    const multi = Buffer.alloc(100_000, 7);
    s3.put("multi.bin", multi);
    const first = await files.readFile({ path: "multi.bin", encoding: "base64" });
    expect(first.truncated).toBe(true);
    expect(first).not.toHaveProperty("contentMd5");
    const next = await files.readFile({
      path: "multi.bin",
      encoding: "base64",
      continuationToken: String(first.continuationToken),
    });
    expect(next).not.toHaveProperty("contentMd5");
    files = tools({ fileBytes: 8 });
    s3.put("over.txt", "0123456789\n");
    expect(await files.readFile({ path: "over.txt", encoding: "utf8" })).not.toHaveProperty("contentMd5");
    expect(await files.readFile({ path: "over.txt", encoding: "utf8", from: "end" })).not.toHaveProperty("contentMd5");
  });

  it("resends a guarded write once its prior proves the first attempt did not apply", async () => {
    s3.put("r.txt", "old\n");
    let puts = 0;
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "PUT") return false;
      puts++;
      if (puts > 1) return false;
      response.writeHead(503, { "content-type": "application/xml", "retry-after": "0" });
      response.end("<Error><Code>SlowDown</Code><Message>busy</Message></Error>");
      return true;
    };
    expect(await write("r.txt", "new\n", md5("old\n"))).toMatchObject({ contentMd5: md5("new\n") });
    expect(puts).toBe(2);
    expect(s3.objects.get("r.txt")?.body.toString()).toBe("new\n");
  });

  it("tells a guarded retry refused by its own late-landing write how to recognise it", async () => {
    s3.put("late.txt", "old\n");
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "PUT") return false;
      response.writeHead(503, { "content-type": "application/xml", "retry-after": "0" });
      response.end("<Error><Code>SlowDown</Code><Message>busy</Message></Error>");
      return true;
    };
    const notApplied = await refusal(write("late.txt", "new\n", md5("old\n")));
    expect(notApplied.code).toBe("WRITE_NOT_APPLIED");
    expect(notApplied.context).toMatchObject({ sentMd5: md5("new\n") });
    s3.intercept = undefined;
    // An earlier attempt the service applies late leaves the sent bytes in place.
    s3.put("late.txt", "new\n");
    const retried = await refusal(write("late.txt", "new\n", md5("old\n")));
    expect(retried.code).toBe("FILE_CHANGED");
    expect(retried.result()).toMatchObject({ contentMd5: notApplied.context.sentMd5 });
    expect(retried.recovery).toContain("sentMd5");
    expect(retried.recovery).toMatch(/landed late/u);
    expect(retried.recovery).not.toContain("without expectedEtag");
  });

  it("names the mistake when expectedEtag is the file's stale ETag rather than its Content MD5", async () => {
    s3.put("etag.txt", "abc", null, md5("abc"));
    (s3.objects.get("etag.txt") as { body: Buffer }).body = Buffer.from("abcd");
    const read = await files.readFile({ path: "etag.txt", encoding: "utf8" });
    expect(read.etag).toBe(md5("abc"));
    const error = await refusal(edit("etag.txt", "abcd", "x", String(read.etag)));
    expect(error.code).toBe("FILE_CHANGED");
    expect(`${error.message} ${error.recovery}`).toMatch(/ETag/u);
    expect(error.message).toMatch(/not its Content MD5|instead of its Content MD5/u);
    expect(error.recovery).toContain("Content MD5");
    expect(error.recovery).toContain("read_file");
    expect(error.recovery).not.toContain("without expectedEtag");
    expect(s3.requestsFor("PUT")).toEqual([]);
    expect(s3.objects.get("etag.txt")?.body.toString()).toBe("abcd");
  });

  it("carries the pre-write ETag, as stat_file reports it, on an uncertain write that read the file first", async () => {
    const failEveryPut = (): void => {
      s3.intercept = (_request, response, recorded) => {
        if (recorded.method !== "PUT") return false;
        s3.put("p.txt", "another writer's content\n");
        response.writeHead(503, { "content-type": "application/xml" });
        response.end("<Error><Code>InternalError</Code><Message>failed</Message></Error>");
        return true;
      };
    };
    for (const attempt of [() => write("p.txt", "new\n", md5("old\n")), () => edit("p.txt", "old", "new")]) {
      s3.intercept = undefined;
      s3.put("p.txt", "old\n");
      const before = await files.statFile({ path: "p.txt" });
      failEveryPut();
      const error = await refusal(attempt());
      expect(error.code).toBe("OUTCOME_UNKNOWN");
      expect(before.etag).toEqual(expect.any(String));
      expect(error.context.preWriteEtag).toBe(before.etag);
      expect(error.recovery).toMatch(
        /^Call stat_file: an ETag still equal to preWriteEtag means the write did not land/u,
      );
      expect(error.recovery).toContain("sentMd5");
    }
  });

  it("points an unguarded write's unknown outcome at the guarded form", async () => {
    s3.put("u.txt", "old\n");
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "PUT") return false;
      response.writeHead(503, { "content-type": "application/xml" });
      response.end("<Error><Code>InternalError</Code><Message>failed</Message></Error>");
      return true;
    };
    const error = await refusal(write("u.txt", "new\n"));
    expect(error.code).toBe("OUTCOME_UNKNOWN");
    expect(error.result()).toMatchObject({ sentMd5: md5("new\n"), observedState: "content" });
    expect(error.recovery).toContain("expectedEtag");
    // An unguarded write reads nothing first, so it has no ETag to compare against.
    expect(error.context).not.toHaveProperty("preWriteEtag");
    expect(error.recovery).not.toContain("stat_file");
  });
});

describe("FILE_CHANGED texts", () => {
  const md5 = (text: string | Buffer): string => createHash("md5").update(text).digest("hex");
  const refusal = async (promise: Promise<unknown>): Promise<DomainError> => {
    const caught = await promise.catch((error: unknown) => error);
    if (!(caught instanceof DomainError)) throw new Error(`expected a DomainError, got ${String(caught)}`);
    return caught;
  };

  it("never tell a caller to drop expectedEtag, across every FILE_CHANGED the file tools raise", async () => {
    const refusals: DomainError[] = [];
    // Guarded write to a file that is gone.
    refusals.push(
      await refusal(
        files.writeFile({ path: "gone.txt", content: "x", encoding: "utf8", mode: 420, expectedEtag: md5("x") }),
      ),
    );
    // Guarded write whose content changed.
    s3.put("c.txt", "theirs\n");
    refusals.push(
      await refusal(
        files.writeFile({ path: "c.txt", content: "mine", encoding: "utf8", mode: 420, expectedEtag: md5("ours\n") }),
      ),
    );
    // Guarded edit passing the stale ETag in place of the Content MD5.
    s3.put("etag.txt", "abc", null, md5("abc"));
    (s3.objects.get("etag.txt") as { body: Buffer }).body = Buffer.from("abcd");
    refusals.push(
      await refusal(
        files.editFile({
          path: "etag.txt",
          edits: [{ oldText: "abcd", newText: "x", replaceAll: false }],
          expectedEtag: md5("abc"),
        }),
      ),
    );
    // A tail page back past a file that shrank.
    s3.put("cut.log", Array.from({ length: 50 }, (_, index) => `line ${index + 1}\n`).join(""));
    const first = await files.readFile({ path: "cut.log", encoding: "utf8", from: "end", limit: 5 });
    s3.put("cut.log", "line 1\n");
    refusals.push(
      await refusal(
        files.readFile({ path: "cut.log", encoding: "utf8", from: "end", beforeByte: Number(first.startByte) }),
      ),
    );
    // A base64 continuation of a file that changed between pages.
    s3.put("bin.dat", Buffer.alloc(40_000, 7));
    const small = tools({ resultBytes: 4096 });
    const page = await small.readFile({ path: "bin.dat", encoding: "base64" });
    s3.put("bin.dat", Buffer.from("changed"));
    refusals.push(
      await refusal(
        small.readFile({ path: "bin.dat", encoding: "base64", continuationToken: String(page.continuationToken) }),
      ),
    );

    expect(refusals.map((error) => error.code)).toEqual(Array(5).fill("FILE_CHANGED"));
    // Each source text is exercised once; a new FILE_CHANGED in files.ts must join this scan.
    expect(new Set(refusals.map((error) => error.message.replace(/\/\S+/gu, "<path>"))).size).toBe(5);
    const source = await readFile(new URL("../src/files.ts", import.meta.url), "utf8");
    expect(source.match(/new DomainError\(\s*"FILE_CHANGED"/gu)).toHaveLength(5);
    for (const error of refusals) {
      const text = `${error.message} ${error.recovery}`;
      expect(text, text).not.toMatch(/without expectedEtag/iu);
      expect(text, text).not.toMatch(
        /\b(drop|omit|remove)\w*\b[^.]*expectedEtag|expectedEtag[^.]*\b(drop|omit|remove)\w*/iu,
      );
      expect(text, text).not.toContain("exec_command in the holding execution");
    }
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

describe("read_file tail", () => {
  const numbered = (count: number, width = 0): string =>
    Array.from({ length: count }, (_, index) => `line ${index + 1}${"x".repeat(width)}\n`).join("");
  const tail = (tool: FileTools, path: string, extra: Record<string, unknown> = {}) =>
    tool.readFile({ path, encoding: "utf8", from: "end", ...extra });

  /**
   * Page backwards from the end until the first byte, following each page's `previous.beforeByte`.
   *
   * @param tool - File tools to read with
   * @param path - File to read
   * @param limit - Lines per page
   * @returns Every page, latest first
   */
  async function pageBack(tool: FileTools, path: string, limit: number): Promise<Record<string, unknown>[]> {
    const pages: Record<string, unknown>[] = [];
    let beforeByte: number | undefined;
    for (let guard = 0; guard < 1000; guard++) {
      const page = await tail(tool, path, { limit, ...(beforeByte === undefined ? {} : { beforeByte }) });
      pages.push(page);
      const previous = page.previous as { beforeByte?: number } | undefined;
      if (previous?.beforeByte === undefined) break;
      beforeByte = previous.beforeByte;
    }
    return pages;
  }

  it("returns the last lines of a small file with line numbers and the forward read before them", async () => {
    const text = numbered(10);
    s3.put("logs/app.log", text);
    expect(await tail(files, "logs/app.log", { limit: 3 })).toEqual({
      resultKind: "file",
      path: "/mnt/archil/logs/app.log",
      encoding: "utf8",
      from: "end",
      content: "line 8\nline 9\nline 10\n",
      sizeBytes: Buffer.byteLength(text),
      etag: `etag-${Buffer.byteLength(text)}`,
      lastModified: "2026-12-09T01:21:33.000Z",
      contentMd5: createHash("md5").update(text).digest("hex"),
      startByte: text.indexOf("line 8"),
      endByte: Buffer.byteLength(text),
      startLine: 8,
      endLine: 10,
      totalLines: 10,
      previous: { offset: 5, limit: 3 },
    });
    expect(await tail(files, "logs/app.log", { limit: 3, lineNumbers: true })).toMatchObject({
      content: "8\tline 8\n9\tline 9\n10\tline 10\n",
    });
    expect(await tail(files, "logs/app.log", { limit: 9 })).toMatchObject({ previous: { offset: 1, limit: 1 } });
    expect(await tail(files, "logs/app.log")).not.toHaveProperty("previous");
    expect(await tail(files, "logs/app.log", { beforeByte: text.indexOf("line 8"), limit: 2 })).toMatchObject({
      content: "line 6\nline 7\n",
      startLine: 6,
      endLine: 7,
      totalLines: 10,
    });
    s3.put("logs/empty.log", "");
    expect(await tail(files, "logs/empty.log")).toMatchObject({
      content: "",
      sizeBytes: 0,
      startByte: 0,
      endByte: 0,
      startLine: 1,
      endLine: 0,
      totalLines: 0,
    });
  });

  it("reads the end of a large file with byte positions and ranged requests only", async () => {
    const text = numbered(300_000);
    expect(Buffer.byteLength(text)).toBeGreaterThan(3 * 1024 * 1024);
    s3.put("logs/big.log", text);
    const page = await tail(files, "logs/big.log", { limit: 5, lineNumbers: true });
    const size = Buffer.byteLength(text);
    const start = size - Buffer.byteLength("line 299996\nline 299997\nline 299998\nline 299999\nline 300000\n");
    expect(page).toMatchObject({
      content: "line 299996\nline 299997\nline 299998\nline 299999\nline 300000\n",
      sizeBytes: size,
      startByte: start,
      endByte: size,
      startLine: null,
      endLine: null,
      totalLines: null,
      previous: { beforeByte: start },
    });
    const gets = s3.requestsFor("GET", "/dsk-test/logs/big.log");
    expect(gets.length).toBeGreaterThan(0);
    for (const request of gets) {
      const range = request.headers.range ?? "";
      expect(range).toMatch(/^bytes=(-\d+|\d+-\d+)$/u);
      expect(range.startsWith("bytes=0-")).toBe(false);
    }
  });

  it("pages back losslessly until byte 0, through lines longer than the budget", async () => {
    const small = tools({ fileBytes: 100, resultBytes: 2000 });
    const text = `${numbered(40)}${"y".repeat(5000)}\n${numbered(30, 50)}`;
    s3.put("logs/mixed.log", text);
    const pages = await pageBack(small, "logs/mixed.log", 7);
    expect(pages.at(-1)?.startByte).toBe(0);
    expect(pages.some((page) => page.cutLine === true)).toBe(true);
    expect(
      pages
        .map((page) => page.content as string)
        .reverse()
        .join(""),
    ).toBe(text);
    // A small file pages back the same way, numbered.
    s3.put("logs/numbered.log", numbered(20));
    const numberedPages = await pageBack(tools({ resultBytes: 2000 }), "logs/numbered.log", 7);
    expect(numberedPages.map((page) => page.startLine)).toEqual([14]);
  });

  it("pages back correctly after the file grew, reporting what each read saw", async () => {
    const small = tools({ fileBytes: 100 });
    const text = numbered(50);
    s3.put("logs/run.log", text);
    const first = await tail(small, "logs/run.log", { limit: 5 });
    s3.put("logs/run.log", `${text}${numbered(5)}`);
    const before = (first.previous as { beforeByte: number }).beforeByte;
    const second = await tail(small, "logs/run.log", { limit: 5, beforeByte: before });
    expect(second).toMatchObject({
      content: "line 41\nline 42\nline 43\nline 44\nline 45\n",
      endByte: before,
      sizeBytes: Buffer.byteLength(text) + Buffer.byteLength(numbered(5)),
    });
  });

  it("refuses a beforeByte past a file that shrank, whatever the service answers", async () => {
    for (const pastEndWholeBody of [false, true]) {
      s3.pastEndWholeBody = pastEndWholeBody;
      s3.put("logs/cut.log", numbered(50));
      const first = await tail(files, "logs/cut.log", { limit: 5 });
      s3.put("logs/cut.log", "line 1\n");
      expect(await code(tail(files, "logs/cut.log", { beforeByte: first.startByte }))).toBe("FILE_CHANGED");
    }
  });

  it("refuses a service that ignores the byte range", async () => {
    const big = Buffer.alloc(2 * 1024 * 1024, 0x61);
    s3.put("logs/huge.log", big);
    s3.intercept = (request, response) => {
      if (request.headers.range === undefined) return false;
      response.writeHead(200, { "content-length": String(big.byteLength), etag: '"e"' });
      response.end(big);
      return true;
    };
    expect(await code(tail(files, "logs/huge.log"))).toBe("PROVIDER_REJECTED");
  });

  it("refuses a forward page beyond the scan limit and points at the tail mode", { timeout: 30_000 }, async () => {
    s3.put("huge.bin", Buffer.concat([Buffer.alloc(TEXT_SCAN_BYTES + (1 << 20), 0x61), Buffer.from("\ntail\n")]));
    const caught = await files.readFile({ path: "huge.bin", encoding: "utf8", offset: 2 }).catch((error) => error);
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe("FILE_TOO_LARGE");
    expect((caught as DomainError).recovery).toBe('Read the end with from "end", then page back with beforeByte.');
  });
});

describe("grep", () => {
  const schemas = buildInputSchemas({ vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 300 });
  const grep = (args: Record<string, unknown>, tool = files) => tool.grep(schemas.grep.parse(args));
  type Match = { path: string; line: number; text: string; cut?: true };
  const located = (result: Record<string, unknown>) =>
    (result.matches as Match[]).map((match) => `${match.path.replace("/mnt/archil/", "")}:${match.line}`);

  beforeEach(() => {
    s3.put("src/a.ts", "import x\nconst OperationBudget = 1;\n");
    s3.put("src/b.ts", "OperationBudget again\nnothing\nthe third OperationBudget");
    s3.put("dist/out.js", "OperationBudget in dist\n");
    s3.put("node_modules/m/index.js", "OperationBudget in a dependency\n");
  });

  it("finds literal and regex matches in key order and reports a complete search", async () => {
    const result = await grep({ pattern: "OperationBudget", directory: "src" });
    expect(result).toEqual({
      resultKind: "matches",
      pattern: "OperationBudget",
      regex: false,
      ignoreCase: false,
      directory: "/mnt/archil/src",
      matches: [
        { path: "/mnt/archil/src/a.ts", line: 2, text: "const OperationBudget = 1;" },
        { path: "/mnt/archil/src/b.ts", line: 1, text: "OperationBudget again" },
        { path: "/mnt/archil/src/b.ts", line: 3, text: "the third OperationBudget" },
      ],
      filesScanned: 2,
      bytesRead:
        Buffer.byteLength("import x\nconst OperationBudget = 1;\n") +
        Buffer.byteLength("OperationBudget again\nnothing\nthe third OperationBudget"),
      skipped: { binary: 0, empty: 0 },
      stoppedBy: null,
    });
    expect(located(await grep({ pattern: "Operation\\w+ (again|in)", regex: true }))).toEqual(["src/b.ts:1"]);
    expect(located(await grep({ pattern: "^const", regex: true, directory: "/mnt/archil/src" }))).toEqual([
      "src/a.ts:2",
    ]);
  });

  it("matches regardless of case only when asked", async () => {
    expect(located(await grep({ pattern: "operationbudget", directory: "src" }))).toEqual([]);
    expect(located(await grep({ pattern: "operationbudget", directory: "src", ignoreCase: true }))).toEqual([
      "src/a.ts:2",
      "src/b.ts:1",
      "src/b.ts:3",
    ]);
    expect(
      located(await grep({ pattern: "OPERATION.UDGET", directory: "src", regex: true, ignoreCase: true })),
    ).toHaveLength(3);
  });

  it("searches only files whose relative path matches include", async () => {
    expect(located(await grep({ pattern: "OperationBudget", include: "src/b.*" }))).toEqual([
      "src/b.ts:1",
      "src/b.ts:3",
    ]);
    expect(s3.requestsFor("GET", "/dsk-test/src/a.ts")).toEqual([]);
  });

  it("skips and reports the default excluded directories, and searches them with exclude []", async () => {
    const defaults = await grep({ pattern: "OperationBudget" });
    expect(located(defaults)).toEqual(["src/a.ts:2", "src/b.ts:1", "src/b.ts:3"]);
    expect(defaults.excluded).toEqual({ count: 2, directories: ["/mnt/archil/dist", "/mnt/archil/node_modules"] });
    expect(located(await grep({ pattern: "OperationBudget", exclude: [] }))).toEqual([
      "dist/out.js:1",
      "node_modules/m/index.js:1",
      "src/a.ts:2",
      "src/b.ts:1",
      "src/b.ts:3",
    ]);
  });

  it("counts binary and 0-byte entries without matching them, fetching no 0-byte entry, and searches a large file", async () => {
    s3.put("src/bin.dat", Buffer.concat([Buffer.from("OperationBudget"), Buffer.from([0, 1, 2])]));
    s3.put("src/bad.txt", Buffer.concat([Buffer.from("OperationBudget\n"), Buffer.from([0xff, 0xfe])]));
    s3.put("src/big.txt", `OperationBudget\n${"z".repeat(1_048_576)}`);
    s3.put("src/empty.ts", "");
    s3.special.add("src/link");
    const result = await grep({ pattern: "OperationBudget", directory: "src" });
    expect(located(result)).toEqual(["src/a.ts:2", "src/b.ts:1", "src/b.ts:3", "src/big.txt:1"]);
    expect(result.skipped).toEqual({ binary: 2, empty: 2 });
    expect(result.filesScanned).toBe(3);
    for (const key of ["src/empty.ts", "src/link"]) expect(s3.requestsFor("GET", `/dsk-test/${key}`), key).toEqual([]);
    expect(s3.requestsFor("HEAD")).toEqual([]);
  });

  it("cuts a long line to a window around its first match", async () => {
    s3.put("src/min.js", `${"a".repeat(1000)}NEEDLE${"b".repeat(1000)}\n`);
    const [match] = (await grep({ pattern: "NEEDLE", directory: "src" })).matches as Match[];
    expect(match?.cut).toBe(true);
    expect(match?.text).toContain("NEEDLE");
    expect(match?.text.startsWith("…")).toBe(true);
    expect(match?.text.endsWith("…")).toBe(true);
    expect(match?.text.length).toBe(242);
  });

  it("resumes after the match limit at the next line, and only says it stopped when more remains", async () => {
    s3.put("src/many.txt", "hit 1\nhit 2\nmiss\nhit 3\nhit 4\nhit 5\n");
    const pages: string[][] = [];
    let token: string | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const page = await grep({
        pattern: "hit",
        directory: "src",
        limit: 2,
        ...(token === undefined ? {} : { continuationToken: token }),
      });
      pages.push(located(page));
      expect(page.stoppedBy === null).toBe(page.continuationToken === undefined);
      if (page.stoppedBy !== null) expect(page.stoppedBy).toBe("matchLimit");
      token = page.continuationToken as string | undefined;
      if (token === undefined) break;
    }
    expect(pages).toEqual([
      ["src/many.txt:1", "src/many.txt:2"],
      ["src/many.txt:4", "src/many.txt:5"],
      ["src/many.txt:6"],
    ]);
    // A limit that falls on the very last match leaves nothing to continue.
    s3.objects.delete("src/many.txt");
    const exact = await grep({ pattern: "OperationBudget", directory: "src", limit: 3 });
    expect(exact).toMatchObject({ stoppedBy: null });
    expect(exact).not.toHaveProperty("continuationToken");
  });

  it("searches a file that changed between pages again from line 1 and says so", async () => {
    s3.put("src/many.txt", "hit 1\nhit 2\nhit 3\n");
    const first = await grep({ pattern: "hit", directory: "src", include: "many.txt", limit: 2 });
    s3.put("src/many.txt", "new hit 1\nnew hit 2\nnew hit 3\nnew hit 4\n");
    const second = await grep({
      pattern: "hit",
      directory: "src",
      include: "many.txt",
      limit: 2,
      continuationToken: first.continuationToken,
    });
    expect(second.restartedFile).toBe("/mnt/archil/src/many.txt");
    expect((second.matches as Match[]).map((match) => match.text)).toEqual(["new hit 1", "new hit 2"]);
  });

  it("stops before the time budget runs out with a token, and the next pages finish the search", async () => {
    for (let index = 0; index < 150; index++) s3.put(`slow/f${String(index).padStart(3, "0")}.txt`, `hit ${index}\n`);
    s3.latency = (recorded) => (recorded.method === "GET" && recorded.path.includes("/slow/f") ? 700 : 0);
    const slow = tools({}, {}, 6000);
    const first = await grep({ pattern: "hit", directory: "slow", limit: 1000 }, slow);
    expect(first.stoppedBy).toBe("budget");
    expect(first.continuationToken).toEqual(expect.any(String));
    const all = located(first);
    let token = first.continuationToken as string | undefined;
    while (token !== undefined) {
      const page = await grep({ pattern: "hit", directory: "slow", limit: 1000, continuationToken: token }, slow);
      all.push(...located(page));
      token = page.continuationToken as string | undefined;
    }
    expect(all).toEqual(Array.from({ length: 150 }, (_, index) => `slow/f${String(index).padStart(3, "0")}.txt:1`));
  }, 60_000);

  it("ends a catastrophic regex within the budget without blocking the event loop", async () => {
    s3.put("evil/a.txt", "aaaa ok\n");
    s3.put("evil/b.txt", `${"a".repeat(40)}b\n`);
    const short = tools({}, {}, 3000);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 50);
    const started = Date.now();
    try {
      const page = await grep({ pattern: "(a+)+$|ok", regex: true, directory: "evil" }, short);
      expect(located(page)).toEqual(["evil/a.txt:1"]);
      expect(page.stoppedBy).toBe("budget");
      expect(page.continuationToken).toEqual(expect.any(String));
      const stalled = await grep({ pattern: "(a+)+$", regex: true, directory: "evil", include: "b.txt" }, short)
        .then(() => undefined)
        .catch((error: unknown) => error);
      expect(stalled).toBeInstanceOf(DomainError);
      expect((stalled as DomainError).code).toBe("INVALID_PATTERN");
      expect((stalled as DomainError).message).toContain("/mnt/archil/evil/b.txt");
    } finally {
      clearInterval(timer);
    }
    expect(Date.now() - started).toBeLessThan(8000);
    expect(ticks).toBeGreaterThan(40);
  }, 20_000);

  it("refuses a regular expression that does not compile", async () => {
    const caught = await grep({ pattern: "(", regex: true }).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe("INVALID_PATTERN");
    expect((caught as DomainError).recovery).toContain("regex false");
  });

  it("refuses a root that is missing or a file", async () => {
    expect(await code(grep({ pattern: "x", directory: "nothing" }))).toBe("NOT_FOUND");
    expect(await code(grep({ pattern: "x", directory: "src/a.ts" }))).toBe("NOT_DIRECTORY");
  });
});

describe("grep beyond small files and fast listings", () => {
  const schemas = buildInputSchemas({ vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 300 });
  const grep = (args: Record<string, unknown>, tool = files) => tool.grep(schemas.grep.parse(args));
  type Match = { path: string; line: number; text: string };
  const located = (result: Record<string, unknown>) =>
    (result.matches as Match[]).map((match) => `${match.path.replace("/mnt/archil/", "")}:${match.line}`);
  const runLog = (): string =>
    `${Array.from({ length: 200_000 }, (_, index) => `ok ${index}\n`).join("")}FAIL: test_x crashed\n${"x\n".repeat(10)}`;

  /**
   * Follow a search's continuation tokens to its end.
   *
   * @param args - Arguments of every page
   * @param tool - File tools to search with
   * @returns Every page in order
   */
  async function allPages(args: Record<string, unknown>, tool = files): Promise<Record<string, unknown>[]> {
    const pages: Record<string, unknown>[] = [];
    let token: string | undefined;
    for (let guard = 0; guard < 200; guard++) {
      const page = await grep({ ...args, ...(token === undefined ? {} : { continuationToken: token }) }, tool);
      pages.push(page);
      token = page.continuationToken as string | undefined;
      if (token === undefined) return pages;
    }
    throw new Error("the search did not end within 200 pages");
  }

  it("searches a log over 1 MiB in bounded ranges and numbers its lines across them", async () => {
    const text = runLog();
    expect(Buffer.byteLength(text)).toBeGreaterThan(1_800_000);
    s3.put("logs/run.log", text);
    for (const include of [undefined, "run.log"]) {
      const result = await grep({ pattern: "FAIL", directory: "logs", ...(include === undefined ? {} : { include }) });
      expect(result).toMatchObject({
        matches: [{ path: "/mnt/archil/logs/run.log", line: 200_001, text: "FAIL: test_x crashed" }],
        filesScanned: 1,
        bytesRead: Buffer.byteLength(text),
        skipped: { binary: 0, empty: 0 },
        stoppedBy: null,
      });
      expect(result).not.toHaveProperty("unsearched");
      expect(renderResult(result)).toContain("\nSearch complete\n/mnt/archil/logs/run.log:200001:FAIL: test_x crashed");
    }
    for (const request of s3.requestsFor("GET", "/dsk-test/logs/run.log")) {
      const range = /^bytes=(\d+)-(\d+)$/u.exec(request.headers.range ?? "");
      expect(range).not.toBeNull();
      expect(Number(range?.[2]) - Number(range?.[1]) + 1).toBeLessThanOrEqual(1_048_576);
    }
    // Control: a log within the read limit.
    s3.put("ctl/run.log", `${Array.from({ length: 60_000 }, (_, index) => `ok ${index}\n`).join("")}FAIL here\n`);
    expect(located(await grep({ pattern: "FAIL", directory: "ctl" }))).toEqual(["ctl/run.log:60001"]);
  });

  it("pages through a large file's matches with tokens, losing and repeating none", async () => {
    const lines = Array.from(
      { length: 260_000 },
      (_, index) => `row ${index + 1}${index % 25_000 === 3 ? " hit" : ""}`,
    );
    s3.put("big/data.txt", `${lines.join("\r\n")}\r\n`);
    s3.put("big/z.txt", "hit after\n");
    const expected = [
      ...lines.flatMap((line, index) => (line.endsWith(" hit") ? [`big/data.txt:${index + 1}`] : [])),
      "big/z.txt:1",
    ];
    for (const regex of [false, true]) {
      const pages = await allPages({ pattern: regex ? "hi[t]" : "hit", regex, directory: "big", limit: 2 });
      expect(pages.flatMap(located)).toEqual(expected);
      expect(pages.slice(0, -1).every((page) => page.stoppedBy === "matchLimit")).toBe(true);
      expect((pages[1]?.matches as Match[] | undefined)?.[0]?.text).toBe("row 50004 hit");
    }
  });

  it("searches a large file again from line 1 when it changes during the search, and names one that never settles", async () => {
    const before = `old hit\n${"old\n".repeat(400_000)}old hit\n`;
    const after = `new hit\n${"new\n".repeat(400_000)}new hit\n`;
    s3.put("moving/log.txt", before, null, "etag-before");
    let ranged = 0;
    s3.intercept = (request) => {
      if (
        request.method === "GET" &&
        request.url?.endsWith("/moving/log.txt") &&
        !/^bytes=0-/u.test(request.headers.range ?? "")
      ) {
        ranged++;
        if (ranged === 1) s3.put("moving/log.txt", after, null, "etag-after");
      }
      return false;
    };
    const once = await grep({ pattern: "hit", directory: "moving" });
    expect(once.restartedFile).toBe("/mnt/archil/moving/log.txt");
    // The match the first read found in the old version is withdrawn.
    expect(once.matches).toEqual([
      { path: "/mnt/archil/moving/log.txt", line: 1, text: "new hit" },
      { path: "/mnt/archil/moving/log.txt", line: 400_002, text: "new hit" },
    ]);
    expect(once.stoppedBy).toBeNull();

    s3.put("moving/log.txt", before, null, "etag-0");
    let version = 0;
    s3.intercept = (request) => {
      if (
        request.method === "GET" &&
        request.url?.endsWith("/moving/log.txt") &&
        !/^bytes=0-/u.test(request.headers.range ?? "")
      ) {
        version++;
        s3.put("moving/log.txt", version % 2 === 0 ? before : after, null, `etag-${version}`);
      }
      return false;
    };
    const restless = await grep({ pattern: "absent", directory: "moving" });
    expect(restless).toMatchObject({
      stoppedBy: null,
      unsearched: { count: 1, files: [{ path: "/mnt/archil/moving/log.txt", reason: "changed" }] },
    });
    const text = renderResult(restless);
    expect(text).not.toContain("Search complete");
    expect(text).toContain("/mnt/archil/moving/log.txt");
  });

  it("skips a line over 1 MiB, numbers the lines after it, and names the file", async () => {
    s3.put("wide/min.js", `hit 1\n${"z".repeat(1_500_000)}\nhit 3\n`);
    const result = await grep({ pattern: "hit", directory: "wide" });
    expect(located(result)).toEqual(["wide/min.js:1", "wide/min.js:3"]);
    expect(result).toMatchObject({
      stoppedBy: null,
      unsearched: { count: 1, files: [{ path: "/mnt/archil/wide/min.js", reason: "longLine" }] },
    });
    expect(renderResult(result)).not.toContain("Search complete");
  });

  it("counts listing work as progress, so a slow sparse listing stops with a token instead of timing out", async () => {
    for (let index = 0; index < 15_000; index++) s3.put(`repo/a${String(index).padStart(5, "0")}.txt`, "miss\n");
    s3.put("repo/z.sql", "hit\n");
    s3.latency = (recorded) => (recorded.query.has("list-type") ? 400 : 0);
    const slow = tools({}, {}, 3000);
    for (const regex of [false, true]) {
      const pages = await allPages({ pattern: "hit", regex, directory: "repo", include: "**/*.sql" }, slow);
      expect(pages.length).toBeGreaterThan(1);
      expect(pages[0]).toMatchObject({ stoppedBy: "budget", continuationToken: expect.any(String) });
      expect(pages.flatMap(located)).toEqual(["repo/z.sql:1"]);
    }
  }, 120_000);

  it("blames a regular expression only for time it ran itself, not for a slow listing", async () => {
    s3.put("evil/b.txt", `${"a".repeat(40)}b\n`);
    s3.latency = (recorded) => (recorded.query.has("list-type") ? 2600 : 0);
    const slow = tools({}, {}, 3000);
    const first = await grep({ pattern: "(a+)+$", regex: true, directory: "evil" }, slow);
    expect(first).toMatchObject({ stoppedBy: "budget", continuationToken: expect.any(String) });
    const stalled = await grep(
      { pattern: "(a+)+$", regex: true, directory: "evil", continuationToken: first.continuationToken },
      slow,
    ).catch((error: unknown) => error);
    expect(stalled).toBeInstanceOf(DomainError);
    expect((stalled as DomainError).code).toBe("INVALID_PATTERN");
  }, 30_000);

  it("suggests the parent directory with include when the directory is a file", async () => {
    s3.put("logs/run.log", "FAIL\n");
    const caught = await grep({ pattern: "FAIL", directory: "logs/run.log" }).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe("NOT_DIRECTORY");
    expect((caught as DomainError).recovery).toContain('directory "/mnt/archil/logs"');
    expect((caught as DomainError).recovery).toContain('include "run.log"');
  });
});

describe("read_file tail consistency", () => {
  it("never mixes two versions of a file that changes between the reads of one tail page", async () => {
    const a = `${"A".repeat(60_000)}\n${"a-line\n".repeat(10_000)}`;
    const b = `${"B\n".repeat(30_000)}\n${"b-line\n".repeat(10_000)}`;
    expect(Buffer.byteLength(a)).toBe(Buffer.byteLength(b));
    s3.put("f.log", a, null, "etag-a");
    let gets = 0;
    s3.intercept = (request) => {
      if (request.method === "GET" && request.url?.endsWith("/f.log")) {
        gets++;
        if (gets === 2) s3.put("f.log", b, null, "etag-b");
      }
      return false;
    };
    const outcome = await files
      .readFile({ path: "f.log", encoding: "utf8", from: "end", limit: 3 })
      .catch((error: unknown) => error);
    if (outcome instanceof DomainError) {
      expect(outcome.code).toBe("FILE_CHANGED");
      return;
    }
    const page = outcome as Record<string, unknown>;
    const consistent =
      (page.content === "a-line\n".repeat(3) && page.startLine === 9999 && page.totalLines === 10_001) ||
      (page.content === "b-line\n".repeat(3) && page.startLine === 39_999 && page.totalLines === 40_001);
    expect(consistent, JSON.stringify({ ...page, content: page.content })).toBe(true);
  });
});

describe("grep across pages of changing and partly searched files", () => {
  const schemas = buildInputSchemas({ vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 300 });
  const grep = (args: Record<string, unknown>, tool = files) => tool.grep(schemas.grep.parse(args));
  type Match = { path: string; line: number; text: string };
  const lines = (result: Record<string, unknown>) => (result.matches as Match[]).map((match) => match.line);

  it("announces a restart when a file grows past the whole-file limit between pages, never silently repeating lines", async () => {
    const text = Array.from({ length: 80_000 }, (_, index) => `hit ${String(index + 1).padStart(6, "0")}\n`).join("");
    expect(Buffer.byteLength(text)).toBeLessThan(1_048_576);
    s3.put("grow/f.txt", text);
    const first = await grep({ pattern: "hit", directory: "grow", limit: 2 });
    expect(lines(first)).toEqual([1, 2]);
    s3.put("grow/f.txt", `${text}${"more hit\n".repeat(30_000)}`);
    const second = await grep({
      pattern: "hit",
      directory: "grow",
      limit: 2,
      continuationToken: first.continuationToken,
    });
    const repeated = lines(second).some((line) => line < 3);
    if (repeated) expect(second.restartedFile).toBe("/mnt/archil/grow/f.txt");
    else expect(lines(second)).toEqual([3, 4]);
  });

  it("never says Search complete on a later page once an earlier page named an unsearched file", async () => {
    s3.put("wide/a.js", `hit\n${"z".repeat(1_100_000)}\nhit\n`);
    s3.put("wide/b.txt", "hit\nhit\nhit\n");
    const pages: Record<string, unknown>[] = [];
    let token: string | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const page = await grep({
        pattern: "hit",
        directory: "wide",
        limit: 2,
        ...(token === undefined ? {} : { continuationToken: token }),
      });
      pages.push(page);
      token = page.continuationToken as string | undefined;
      if (token === undefined) break;
    }
    expect(pages.length).toBeGreaterThan(1);
    expect(pages[0]).toHaveProperty("unsearched");
    for (const page of pages) expect(renderResult(page)).not.toContain("Search complete");
    expect(pages.at(-1)).toMatchObject({ stoppedBy: null, unsearched: { count: 1 } });
    expect(renderResult(pages.at(-1) ?? {})).toContain("Search finished, except for the file not searched in full");
  });

  it("searches a log that grows during the search up to the size it first saw, and says the rest was not searched", async () => {
    const filler = "x".repeat(99);
    const body = `hit early\n${`${filler}\n`.repeat(21_000)}`;
    expect(Buffer.byteLength(body)).toBeGreaterThan(2 * 1_048_576);
    s3.put("live/run.log", body);
    let gets = 0;
    s3.intercept = (request) => {
      if (request.method === "GET" && request.url?.endsWith("/live/run.log")) {
        gets++;
        if (gets === 2) s3.put("live/run.log", `${body}late hit\n`.repeat(1));
      }
      return false;
    };
    const result = await grep({ pattern: "hit", directory: "live" });
    expect(result.matches).toEqual([{ path: "/mnt/archil/live/run.log", line: 1, text: "hit early" }]);
    expect(result).toMatchObject({
      stoppedBy: null,
      unsearched: {
        count: 1,
        files: [
          {
            path: "/mnt/archil/live/run.log",
            reason: "grew",
            searchedBytes: Buffer.byteLength(body),
            sizeBytes: Buffer.byteLength(body) + Buffer.byteLength("late hit\n"),
          },
        ],
      },
    });
    const text = renderResult(result);
    expect(text).not.toContain("Search complete");
    expect(text).toContain('read_file from "end"');

    // Growth between pages continues the search where it stopped instead of restarting it.
    s3.intercept = undefined;
    s3.put("live/run.log", `${body}hit at the end\n`);
    const first = await grep({ pattern: "hit", directory: "live", limit: 1 });
    expect(lines(first)).toEqual([1]);
    s3.put("live/run.log", `${body}hit at the end\nhit after the first page\n`);
    const second = await grep({
      pattern: "hit",
      directory: "live",
      limit: 1,
      continuationToken: first.continuationToken,
    });
    expect(second).not.toHaveProperty("restartedFile");
    expect(lines(second)).toEqual([21_002]);
    expect(second).toMatchObject({ stoppedBy: null, unsearched: { files: [{ reason: "grew" }] } });

    // A rewrite of the same size is still a change, not growth.
    s3.put("live/run.log", body, null, "etag-0");
    let rewrites = 0;
    s3.intercept = (request) => {
      if (
        request.method === "GET" &&
        request.url?.endsWith("/live/run.log") &&
        !/^bytes=0-/u.test(request.headers.range ?? "")
      ) {
        rewrites++;
        s3.put("live/run.log", body.replace("hit early", "hit EARLY"), null, `etag-${rewrites}`);
      }
      return false;
    };
    expect(await grep({ pattern: "absent", directory: "live" })).toMatchObject({
      unsearched: { files: [{ reason: "changed" }] },
    });
  });
});

describe("grep tells an append from a longer rewrite", () => {
  const schemas = buildInputSchemas({ vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 300 });
  const grep = (args: Record<string, unknown>, tool = files) => tool.grep(schemas.grep.parse(args));
  type Match = { path: string; line: number; text: string };
  const texts = (result: Record<string, unknown>) => (result.matches as Match[]).map((match) => match.text);
  const reasons = (result: Record<string, unknown>) =>
    ((result.unsearched as { files: { reason: string }[] } | undefined)?.files ?? []).map((file) => file.reason);
  // The same first lines, as a rerun of `cmd > out.log` prints, then a different run.
  const header = "build banner\n".repeat(1000);
  const oldRun = `${header}old hit 1\n${"old row\n".repeat(300_000)}old hit 2\n`;
  const newRun = `${header}new hit 1\n${"new row, longer\n".repeat(300_000)}new hit 2\n`;

  /**
   * Follow a limit-1 search from a token to its end.
   *
   * @param token - Token of the page before
   * @returns Every match text, whether any page restarted the file, and the last page's unsearched reasons
   */
  async function rest(token: unknown): Promise<{ texts: string[]; restarted: boolean; reasons: string[] }> {
    const all: string[] = [];
    let restarted = false;
    let next = token as string | undefined;
    let last: Record<string, unknown> = {};
    while (next !== undefined) {
      last = await grep({ pattern: "hit", directory: "out", limit: 1, continuationToken: next });
      all.push(...texts(last));
      restarted ||= last.restartedFile !== undefined;
      next = last.continuationToken as string | undefined;
    }
    return { texts: all, restarted, reasons: reasons(last) };
  }

  it("restarts, never reporting growth, when a longer rewrite replaces the file between pages", async () => {
    expect(Buffer.byteLength(oldRun)).toBeGreaterThan(2 * 1_048_576);
    expect(Buffer.byteLength(newRun)).toBeGreaterThan(Buffer.byteLength(oldRun));
    s3.put("out/run.log", oldRun);
    const first = await grep({ pattern: "hit", directory: "out", limit: 1 });
    expect(texts(first)).toEqual(["old hit 1"]);
    s3.put("out/run.log", newRun);
    expect(await rest(first.continuationToken)).toEqual({
      texts: ["new hit 1", "new hit 2"],
      restarted: true,
      reasons: [],
    });
  });

  it("still reports a true append between pages as growth", async () => {
    s3.put("out/run.log", oldRun);
    const first = await grep({ pattern: "hit", directory: "out", limit: 1 });
    s3.put("out/run.log", `${oldRun}appended hit\n`);
    expect(await rest(first.continuationToken)).toEqual({ texts: ["old hit 2"], restarted: false, reasons: ["grew"] });
  });

  it("tells a longer rewrite from an append between the ranges of one page", async () => {
    for (const [replacement, expected] of [
      [newRun, { restarted: true, texts: ["new hit 1", "new hit 2"], reasons: [] as string[] }],
      [`${oldRun}appended hit\n`, { restarted: false, texts: ["old hit 1", "old hit 2"], reasons: ["grew"] }],
    ] as const) {
      s3.put("out/run.log", oldRun);
      let gets = 0;
      s3.intercept = (request) => {
        if (request.method === "GET" && request.url?.endsWith("/out/run.log") && ++gets === 2)
          s3.put("out/run.log", replacement);
        return false;
      };
      const result = await grep({ pattern: "hit", directory: "out" });
      s3.intercept = undefined;
      expect(result.restartedFile !== undefined, replacement.slice(-20)).toBe(expected.restarted);
      expect(texts(result)).toEqual(expected.texts);
      expect(reasons(result)).toEqual(expected.reasons);
    }
  });

  it("checks the anchors again on every growth, so a rewrite after a confirmed append is never read as growth", async () => {
    expect(Buffer.byteLength(oldRun)).toBeGreaterThan(2 * 1_048_576);
    s3.put("out/run.log", oldRun);
    let ranges = 0;
    s3.intercept = (request) => {
      const range = /^bytes=(\d+)-(\d+)$/u.exec(request.headers.range ?? "");
      if (request.method !== "GET" || !request.url?.endsWith("/out/run.log") || range === null) return false;
      // Count the search's ranges, not the 4 KiB anchor reads.
      if (Number(range[2]) - Number(range[1]) + 1 <= 4096) return false;
      ranges++;
      if (ranges === 2) s3.put("out/run.log", `${oldRun}appended hit\n`);
      if (ranges === 3) s3.put("out/run.log", newRun);
      return false;
    };
    const result = await grep({ pattern: "hit", directory: "out" });
    expect(result.restartedFile).toBe("/mnt/archil/out/run.log");
    expect(reasons(result)).not.toContain("grew");
    expect(texts(result)).toEqual(["new hit 1", "new hit 2"]);
  });

  it("counts a file with a long line once when it is searched again after a change", async () => {
    const wide = `hit\n${"z".repeat(1_100_000)}\n${"row\n".repeat(300_000)}hit\n`;
    s3.put("wide/a.js", wide, null, "etag-1");
    let ranged = 0;
    s3.intercept = (request) => {
      if (request.method === "GET" && request.url?.endsWith("/wide/a.js") && ++ranged === 3)
        s3.put("wide/a.js", wide.replace("row", "ROW"), null, "etag-2");
      return false;
    };
    const result = await grep({ pattern: "hit", directory: "wide" });
    expect(result.restartedFile).toBe("/mnt/archil/wide/a.js");
    expect(result.unsearched).toEqual({
      count: 1,
      earlier: 0,
      files: [{ path: "/mnt/archil/wide/a.js", reason: "longLine" }],
    });
  });
});

describe("waiting behind a checkout", () => {
  const md5 = (text: string) => createHash("md5").update(text).digest("hex");

  /**
   * Refuse every PUT with Archil's write-delegation 409 while the hold lasts; reads pass through.
   *
   * @param held - The hold's switch
   * @param held.value - Whether a checkout currently holds the path
   */
  function holdWrites(held: { value: boolean }): void {
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "PUT" || !held.value) return false;
      response.writeHead(409, { "content-type": "application/xml" });
      response.end(
        "<Error><Code>OperationAborted</Code><Message>The path /proj cannot be written because another client holds a write delegation. Release the delegation before retrying.</Message></Error>",
      );
      return true;
    };
  }

  /**
   * File tools on a virtual clock whose sleeps advance it and run `onSleep` first.
   *
   * @param onSleep - Called with each sleep and every sleep so far, before the clock advances
   * @returns The tools, their clock, the recorded sleeps and the logger
   */
  function waitingTools(onSleep: (ms: number, slept: number[]) => void = () => undefined) {
    const clock = { now: 1_000_000 };
    const slept: number[] = [];
    const logger = new SilentLogger();
    const waiting = tools(
      {},
      {
        now: () => clock.now,
        logger,
        sleep: async (ms) => {
          slept.push(ms);
          onSleep(ms, slept);
          clock.now += ms;
        },
      },
    );
    return { waiting, clock, slept, logger };
  }

  async function failure(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      if (error instanceof DomainError) return error;
      throw error;
    }
    throw new Error("expected DomainError");
  }

  const puts = () => s3.requests.filter((request) => request.method === "PUT").length;

  const own = (overrides: Partial<CheckoutHolder> = {}): CheckoutHolder => ({
    executionId: "exe-0123456789ab-0011223344556677",
    label: "Build the site",
    status: "running",
    runningSeconds: 42,
    own: true,
    ...overrides,
  });
  const RECOVERY =
    "Wait and retry, pass checkoutWaitSeconds to wait behind the holder (write_file and edit_file take it), or write a path outside the checkout.";

  it("names an own running holder by ID and label, with the path as passed, and offers terminate_process", async () => {
    holdWrites({ value: true });
    const asked: string[] = [];
    const named = tools(
      {},
      {
        describeHolders: async (absolutePath) => {
          asked.push(absolutePath);
          return { holders: [own()], otherClients: 0 };
        },
      },
    );
    const error = await failure(named.writeFile({ path: "proj/a.txt", content: "x", encoding: "utf8", mode: 420 }));
    expect(error.code).toBe("DELEGATION_CONFLICT");
    expect(asked).toEqual(["/mnt/archil/proj/a.txt"]);
    expect(error.message).toBe(
      '"proj/a.txt" is checked out by exe-0123456789ab-0011223344556677 "Build the site" (running for 42 s; started through this server). Nothing was written.',
    );
    expect(error.recovery).toBe(
      `${RECOVERY} If you no longer need exe-0123456789ab-0011223344556677, stop it with terminate_process.`,
    );
    expect(error.context.detail).toContain("write delegation");
  });

  it("says another client, with no raw IDs, for a holder it cannot map, and waits rather than stop a settling one", async () => {
    holdWrites({ value: true });
    s3.put("proj/b.txt", "one\n");
    const unmapped = tools({}, { describeHolders: async () => ({ holders: [], otherClients: 1 }) });
    const other = await failure(
      unmapped.editFile({
        path: "/mnt/archil/proj/b.txt",
        edits: [{ oldText: "one", newText: "two", replaceAll: false }],
      }),
    );
    expect(other.message).toBe('"/mnt/archil/proj/b.txt" is checked out by another client. Nothing was written.');
    expect(other.recovery).toBe(RECOVERY);
    expect(other.message).not.toMatch(/inode|client [0-9a-f-]{8,}|delegation/iu);
    const settling = tools(
      {},
      { describeHolders: async () => ({ holders: [own({ status: "unknown", runningSeconds: 5 })], otherClients: 0 }) },
    );
    const waiting = await failure(
      settling.writeFile({ path: "proj/c.txt", content: "x", encoding: "utf8", mode: 420 }),
    );
    expect(waiting.recovery).not.toContain("terminate_process");
    expect(waiting.recovery).toContain("cleanup is still being confirmed");
  });

  it("falls back to another client, with the same recovery, when the holder lookup fails or is absent", async () => {
    holdWrites({ value: true });
    const logger = new SilentLogger();
    const failing = tools(
      {},
      {
        logger,
        describeHolders: async () => {
          throw new Error("listing exploded");
        },
      },
    );
    for (const candidate of [failing, files, tools({}, { describeHolders: async () => undefined })]) {
      const error = await failure(
        candidate.writeFile({ path: "proj/a.txt", content: "x", encoding: "utf8", mode: 420 }),
      );
      expect(error.code).toBe("DELEGATION_CONFLICT");
      expect(error.message).toBe('"proj/a.txt" is checked out by another client. Nothing was written.');
      expect(error.recovery).toBe(RECOVERY);
    }
    expect(logger.events.find((event) => event.name === "file.holders_unavailable")?.fields).toMatchObject({
      tool: "write_file",
      path: "/mnt/archil/proj/a.txt",
      reason: "listing exploded",
    });
  });

  it("keeps waitedSeconds and attempts beside the holder once a wait ran out, and asks for a longer wait", async () => {
    holdWrites({ value: true });
    const clock = { now: 1_000_000 };
    const waiting = tools(
      {},
      {
        now: () => clock.now,
        sleep: async (ms) => {
          clock.now += ms;
        },
        describeHolders: async () => ({ holders: [own()], otherClients: 0 }),
      },
    );
    const error = await failure(
      waiting.writeFile({ path: "proj/a.txt", content: "x", encoding: "utf8", mode: 420, checkoutWaitSeconds: 4 }),
    );
    expect(error.context).toMatchObject({ waitedSeconds: 3, attempts: 3 });
    expect(error.context.detail).toContain("write delegation");
    expect(error.message).toContain("exe-0123456789ab-0011223344556677");
    expect(error.recovery).toContain("pass a longer checkoutWaitSeconds");
  });

  it("keeps the message within the error bound however many long-labelled holders there are", async () => {
    holdWrites({ value: true });
    const holders = Array.from({ length: 8 }, (_, index) =>
      own({ executionId: `exe-0123456789ab-00112233445566${String(index).padStart(2, "0")}`, label: "L".repeat(128) }),
    );
    const many = tools({}, { describeHolders: async () => ({ holders, otherClients: 2 }) });
    const error = await failure(many.writeFile({ path: "proj/a.txt", content: "x", encoding: "utf8", mode: 420 }));
    expect(Buffer.byteLength(error.message, "utf8")).toBeLessThanOrEqual(ERROR_DETAIL_BYTES);
    expect(Buffer.byteLength(error.recovery, "utf8")).toBeLessThanOrEqual(ERROR_DETAIL_BYTES);
    expect(error.message).toMatch(/more executions and 2 other clients\. Nothing was written\.$/u);
  });

  it("fails at once without retrying when checkoutWaitSeconds is 0", async () => {
    holdWrites({ value: true });
    const { waiting, slept } = waitingTools();
    const error = await failure(
      waiting.writeFile({ path: "proj/a.txt", content: "x", encoding: "utf8", mode: 420, checkoutWaitSeconds: 0 }),
    );
    expect(error.code).toBe("DELEGATION_CONFLICT");
    expect(puts()).toBe(1);
    expect(slept).toEqual([]);
    expect(error.context).not.toHaveProperty("attempts");
  });

  it("writes once the hold clears, backing off from 1 s", async () => {
    const held = { value: true };
    holdWrites(held);
    const { waiting, slept, logger } = waitingTools((_ms, sleeps) => {
      if (sleeps.length === 2) held.value = false;
    });
    const result = await waiting.writeFile({
      path: "proj/a.txt",
      content: "x",
      encoding: "utf8",
      mode: 420,
      checkoutWaitSeconds: 30,
    });
    expect(result).toMatchObject({ path: "/mnt/archil/proj/a.txt", contentMd5: md5("x") });
    expect(slept).toEqual([1_000, 2_000]);
    expect(logger.events.find((event) => event.name === "file.conflict_wait")?.fields).toMatchObject({
      tool: "write_file",
      path: "/mnt/archil/proj/a.txt",
      waitSeconds: 30,
      attempts: 3,
      outcome: "written",
    });
  });

  it("re-reads after the wait, so a guarded write refuses the holder's change with FILE_CHANGED", async () => {
    s3.put("proj/a.txt", "before\n");
    const held = { value: true };
    holdWrites(held);
    const { waiting, logger } = waitingTools(() => {
      s3.put("proj/a.txt", "holder wrote this\n");
      held.value = false;
    });
    const error = await failure(
      waiting.writeFile({
        path: "proj/a.txt",
        content: "mine\n",
        encoding: "utf8",
        mode: 420,
        expectedEtag: md5("before\n"),
        checkoutWaitSeconds: 30,
      }),
    );
    expect(error.code).toBe("FILE_CHANGED");
    expect(s3.objects.get("proj/a.txt")?.body.toString()).toBe("holder wrote this\n");
    expect(logger.events.find((event) => event.name === "file.conflict_wait")?.fields).toMatchObject({
      outcome: "changed",
    });
  });

  it("re-reads after the wait, so an edit whose text the holder removed fails with EDIT_NO_MATCH", async () => {
    s3.put("proj/a.txt", "alpha\n");
    const held = { value: true };
    holdWrites(held);
    const { waiting } = waitingTools(() => {
      s3.put("proj/a.txt", "beta\n");
      held.value = false;
    });
    const error = await failure(
      waiting.editFile({
        path: "proj/a.txt",
        edits: [{ oldText: "alpha", newText: "gamma", replaceAll: false }],
        checkoutWaitSeconds: 30,
      }),
    );
    expect(error.code).toBe("EDIT_NO_MATCH");
    expect(s3.objects.get("proj/a.txt")?.body.toString()).toBe("beta\n");
  });

  it("applies an edit to the content the holder left", async () => {
    s3.put("proj/a.txt", "alpha\n");
    const held = { value: true };
    holdWrites(held);
    const { waiting } = waitingTools(() => {
      s3.put("proj/a.txt", "alpha\nbeta\n");
      held.value = false;
    });
    await waiting.editFile({
      path: "proj/a.txt",
      edits: [{ oldText: "alpha", newText: "gamma", replaceAll: false }],
      checkoutWaitSeconds: 30,
    });
    expect(s3.objects.get("proj/a.txt")?.body.toString()).toBe("gamma\nbeta\n");
  });

  it("keeps retrying for the whole wait up to 40 s, past the operation budget's own reserve", async () => {
    holdWrites({ value: true });
    const { waiting, clock } = waitingTools();
    const start = clock.now;
    const error = await failure(
      waiting.writeFile({ path: "proj/a.txt", content: "x", encoding: "utf8", mode: 420, checkoutWaitSeconds: 30 }),
    );
    expect(error.code).toBe("DELEGATION_CONFLICT");
    // Retries resume at 1, 3, 7, 11, ... 27 s; the next would start at 31 s, past the 30 s wait.
    expect(clock.now - start).toBeGreaterThan(20_000);
    expect(clock.now - start).toBeLessThanOrEqual(30_000);
  });

  it("never retries a 1 s wait, since the first retry comes 1 s after the conflict", async () => {
    holdWrites({ value: true });
    const { waiting, slept } = waitingTools();
    await failure(
      waiting.writeFile({ path: "proj/a.txt", content: "x", encoding: "utf8", mode: 420, checkoutWaitSeconds: 1 }),
    );
    expect(slept).toEqual([]);
    expect(puts()).toBe(1);
  });

  it("never starts a retry with less than 10 s left, so 50 s of waiting cannot pass 50 s", async () => {
    holdWrites({ value: true });
    const { waiting, clock, slept, logger } = waitingTools();
    const start = clock.now;
    const error = await failure(
      waiting.writeFile({ path: "proj/a.txt", content: "x", encoding: "utf8", mode: 420, checkoutWaitSeconds: 50 }),
    );
    expect(error.code).toBe("DELEGATION_CONFLICT");
    expect(slept.slice(0, 3)).toEqual([1_000, 2_000, 4_000]);
    expect(Math.max(...slept)).toBe(4_000);
    expect(clock.now - start).toBeLessThanOrEqual(40_000);
    expect(puts()).toBe(slept.length + 1);
    expect(error.context).toEqual({
      waitedSeconds: (clock.now - start) / 1000,
      attempts: slept.length + 1,
      detail: expect.stringContaining("write delegation"),
    });
    expect(logger.events.find((event) => event.name === "file.conflict_wait")?.fields).toMatchObject({
      outcome: "conflict",
    });
  });

  it("stops waiting when the request is cancelled and returns the last conflict", async () => {
    holdWrites({ value: true });
    const logger = new SilentLogger();
    const waiting = tools({}, { logger });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const began = Date.now();
    const error = await failure(
      waiting.writeFile(
        { path: "proj/a.txt", content: "x", encoding: "utf8", mode: 420, checkoutWaitSeconds: 30 },
        controller.signal,
      ),
    );
    expect(error.code).toBe("DELEGATION_CONFLICT");
    expect(Date.now() - began).toBeLessThan(900);
    expect(logger.events.find((event) => event.name === "file.conflict_wait")?.fields).toMatchObject({
      outcome: "cancelled",
    });
  });

  it("does not retry an error other than a delegation conflict", async () => {
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "PUT") return false;
      response.writeHead(403, { "content-type": "application/xml" });
      response.end("<Error><Code>AccessDenied</Code><Message>no</Message></Error>");
      return true;
    };
    const { waiting, slept } = waitingTools();
    const error = await failure(
      waiting.writeFile({ path: "proj/a.txt", content: "x", encoding: "utf8", mode: 420, checkoutWaitSeconds: 30 }),
    );
    expect(error.code).not.toBe("DELEGATION_CONFLICT");
    expect(puts()).toBe(1);
    expect(slept).toEqual([]);
  });
});

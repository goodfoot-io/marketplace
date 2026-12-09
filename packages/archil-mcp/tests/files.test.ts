/**
 * Exercises the five native file tools against an in-memory fake S3 object API,
 * covering path policy, paging budgets, conflicts and encoding.
 *
 * @summary Unit tests for the native file tools
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, type Limits } from "../src/config.js";
import { DomainError } from "../src/errors.js";
import { decodeContent, type FileToolOptions, FileTools, pageEntryBudget } from "../src/files.js";
import { ObjectClient } from "../src/object-client.js";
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

/**
 * Build an outgoing-message bound whose page entry budget is exactly `bytes`.
 *
 * @param bytes - Desired per-page entry budget in bytes
 * @returns Outgoing-message limit in bytes to configure on the tools under test
 */
function outgoingFor(bytes: number): number {
  const base = 4096 + 2 * 16 * 1024;
  expect(pageEntryBudget(base + 2 * bytes)).toBe(bytes);
  return base + 2 * bytes;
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
      etag: "put-17",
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
      kind: "object",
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

describe("list_files", () => {
  beforeEach(() => {
    s3.put("a.txt", "1");
    s3.put(".hidden", "1");
    s3.put("src/x.ts", "1");
    s3.put("src/deep/y.ts", "1");
    s3.mkdir("emptydir");
  });

  it("lists immediate children with directories", async () => {
    const result = await files.listFiles({ path: ".", recursive: false, limit: 1000 });
    expect(result.continuationToken).toBeNull();
    expect(result).toMatchObject({ resultKind: "files", path: "/mnt/archil", recursive: false });
    expect((result.entries as { path: string; kind: string }[]).map((entry) => [entry.path, entry.kind])).toEqual([
      ["/mnt/archil/.hidden", "object"],
      ["/mnt/archil/a.txt", "object"],
      ["/mnt/archil/emptydir", "directory"],
      ["/mnt/archil/src", "directory"],
    ]);
    const src = await files.listFiles({ path: "src", recursive: false, limit: 1000 });
    expect((src.entries as { path: string }[]).map((entry) => entry.path)).toEqual([
      "/mnt/archil/src/x.ts",
      "/mnt/archil/src/deep",
    ]);
  });

  it("lists recursive object entries without directory markers", async () => {
    const result = await files.listFiles({ path: "/mnt/archil", recursive: true, limit: 1000 });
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
        ...(token === undefined ? {} : { continuationToken: token }),
      });
      seen.push(...(result.entries as { path: string }[]).map((entry) => entry.path));
      token = (result.continuationToken as string | null) ?? undefined;
      pages++;
      if (pages === 1 && token !== undefined)
        expect(
          await code(files.listFiles({ path: "many", recursive: false, limit: 8, continuationToken: token })),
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
    const result = await files.listFiles({ path: "p", recursive: true, limit: 1000 });
    expect((result.entries as unknown[]).length).toBe(10);
  });

  it("returns an empty listing for an existing empty directory and errors for others", async () => {
    expect(await files.listFiles({ path: "emptydir", recursive: false, limit: 10 })).toMatchObject({
      entries: [],
      continuationToken: null,
    });
    expect(await code(files.listFiles({ path: "missing", recursive: false, limit: 10 }))).toBe("NOT_FOUND");
    expect(await code(files.listFiles({ path: "a.txt", recursive: false, limit: 10 }))).toBe("NOT_DIRECTORY");
    expect(await code(files.listFiles({ path: "/etc", recursive: false, limit: 10 }))).toBe("UNSUPPORTED_PATH");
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
    const result = await files.glob({ pattern: "**/*.{ts,tsx}", directory: "project", limit: 100 });
    expect(result).toMatchObject({
      resultKind: "files",
      directory: "/mnt/archil/project",
      pattern: "**/*.{ts,tsx}",
      paths: ["/mnt/archil/project/src/index.ts", "/mnt/archil/project/test/app.test.tsx"],
      scanLimitReached: false,
      continuationToken: null,
    });
    const hidden = await files.glob({ pattern: "**/config", directory: ".", limit: 100 });
    expect(hidden.paths).toEqual(["/mnt/archil/project/.git/config"]);
    const shallow = await files.glob({ pattern: "*.ts", directory: "project", limit: 100 });
    expect(shallow.paths).toEqual([]);
  });

  it("narrows the provider listing to the literal prefix", async () => {
    await files.glob({ pattern: "src/*.ts", directory: "project", limit: 100 });
    expect(s3.requestsFor("GET").at(-1)?.query.get("prefix")).toBe("project/src/");
  });

  it("anchors absolute patterns at the workspace root", async () => {
    const result = await files.glob({ pattern: "/mnt/archil/other/*.ts", directory: ".", limit: 100 });
    expect(result.paths).toEqual(["/mnt/archil/other/x.ts"]);
    expect(await code(files.glob({ pattern: "/mnt/archil/other/*.ts", directory: "project", limit: 100 }))).toBe(
      "INVALID_ARGUMENT",
    );
    expect(await code(files.glob({ pattern: "/etc/*.conf", directory: ".", limit: 100 }))).toBe("UNSUPPORTED_PATH");
    expect(await code(files.glob({ pattern: "/mnt/archil-x/*", directory: ".", limit: 100 }))).toBe("UNSUPPORTED_PATH");
    expect(await code(files.glob({ pattern: "!*.ts", directory: ".", limit: 100 }))).toBe("INVALID_PATTERN");
    expect(s3.requestsFor("GET")).toHaveLength(1);
  });

  it("bounds a scan and resumes with a continuation token, even with no matches", async () => {
    const limited = tools({ globScanEntries: 2 });
    let result = await limited.glob({ pattern: "**/*.md", directory: ".", limit: 100 });
    expect(result).toMatchObject({ paths: [], scannedEntries: 2, scanLimitReached: true });
    expect(result.continuationToken).not.toBeNull();
    const found: string[] = [];
    let calls = 1;
    while (result.continuationToken !== null) {
      result = await limited.glob({
        pattern: "**/*.md",
        directory: ".",
        limit: 100,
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
    const first = await files.glob({ pattern: "**", directory: ".", limit: 2 });
    expect((first.paths as string[]).length).toBe(2);
    expect(first.continuationToken).not.toBeNull();
    const rest = await files.glob({
      pattern: "**",
      directory: ".",
      limit: 2,
      continuationToken: first.continuationToken as string,
    });
    expect([...(first.paths as string[]), ...(rest.paths as string[])]).toHaveLength(4);
    expect(
      await code(
        files.glob({ pattern: "*", directory: ".", limit: 2, continuationToken: first.continuationToken as string }),
      ),
    ).toBe("CURSOR_INVALID");
  });
});

describe("revised file contract", () => {
  it("uses NOT_FOUND and NOT_DIRECTORY for glob search roots", async () => {
    s3.put("file.txt", "x");
    s3.mkdir("empty");
    expect(await code(files.glob({ pattern: "*", directory: "missing", limit: 10 }))).toBe("NOT_FOUND");
    expect(await code(files.glob({ pattern: "*", directory: "file.txt", limit: 10 }))).toBe("NOT_DIRECTORY");
    expect(await files.glob({ pattern: "*", directory: "empty", limit: 10 })).toMatchObject({
      paths: [],
      continuationToken: null,
    });
  });

  it("reports an error, not an empty listing, when directory verification fails", async () => {
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "HEAD") return false;
      response.writeHead(500);
      response.end();
      return true;
    };
    expect(await code(files.listFiles({ path: "maybe", recursive: false, limit: 10 }))).toBe("RESOURCE_UNAVAILABLE");
    expect(await code(files.glob({ pattern: "*", directory: "maybe", limit: 10 }))).toBe("RESOURCE_UNAVAILABLE");
  });

  it("returns FILE_OPERATION_TIMEOUT when a read-only call exhausts its total budget", async () => {
    const slow = tools({}, {}, 400);
    s3.intercept = (_request, _response, recorded) => recorded.method === "HEAD";
    expect(await code(slow.statFile({ path: "x" }))).toBe("FILE_OPERATION_TIMEOUT");
    expect(await code(slow.listFiles({ path: "x", recursive: false, limit: 10 }))).toBe("FILE_OPERATION_TIMEOUT");
    expect(await code(slow.readFile({ path: "x", encoding: "utf8" }))).toBe("FILE_OPERATION_TIMEOUT");
  });

  it("bounds list pages by serialized bytes and keeps the first omitted entry", async () => {
    for (let index = 0; index < 6; index++) s3.put(`d/${"n".repeat(40)}${index}`, "x");
    const oneEntry = Buffer.byteLength(
      JSON.stringify({
        path: `/mnt/archil/d/${"n".repeat(40)}0`,
        kind: "object",
        sizeBytes: 1,
        etag: "etag-1",
        lastModified: "2026-12-09T01:21:33.000Z",
      }),
    );
    const small = tools({ outgoingMessageBytes: outgoingFor(2 * (oneEntry + 1) + 5) });
    const seen: string[] = [];
    let token: string | null = null;
    let pages = 0;
    do {
      const result = await small.listFiles({
        path: "d",
        recursive: false,
        limit: 1000,
        ...(token === null ? {} : { continuationToken: token }),
      });
      const entries = result.entries as { path: string }[];
      expect(entries.length).toBeLessThanOrEqual(2);
      seen.push(...entries.map((entry) => entry.path));
      token = result.continuationToken as string | null;
      pages++;
    } while (token !== null);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(6);
  });

  it("bounds glob pages by serialized bytes and retains the first omitted match", async () => {
    for (let index = 0; index < 5; index++) s3.put(`g/${"m".repeat(30)}${index}.ts`, "x");
    const oneMatch = Buffer.byteLength(JSON.stringify(`/mnt/archil/g/${"m".repeat(30)}0.ts`)) + 1;
    const small = tools({ outgoingMessageBytes: outgoingFor(2 * oneMatch) });
    const first = await small.glob({ pattern: "*.ts", directory: "g", limit: 1000 });
    expect(first.paths).toHaveLength(2);
    // The g/ directory marker is scanned (and skipped) before the two matches.
    expect(first.scannedEntries).toBe(3);
    const found = [...(first.paths as string[])];
    let token = first.continuationToken as string | null;
    while (token !== null) {
      const next = await small.glob({ pattern: "*.ts", directory: "g", limit: 1000, continuationToken: token });
      found.push(...(next.paths as string[]));
      token = next.continuationToken as string | null;
    }
    expect(found).toEqual(Array.from({ length: 5 }, (_, index) => `/mnt/archil/g/${"m".repeat(30)}${index}.ts`));
  });

  it("shares bounded continuation state between list_files and glob", async () => {
    for (let index = 0; index < 4; index++) s3.put(`c/f${index}`, "x");
    let now = 0;
    const bounded = tools({}, { continuation: { maxTokens: 2, maxBytes: 1 << 20, idleMs: 1000 }, now: () => now });
    const list = await bounded.listFiles({ path: "c", recursive: false, limit: 1 });
    await bounded.glob({ pattern: "*", directory: "c", limit: 1 });
    await bounded.glob({ pattern: "f*", directory: "c", limit: 1 });
    expect(
      await code(
        bounded.listFiles({
          path: "c",
          recursive: false,
          limit: 1,
          continuationToken: list.continuationToken as string,
        }),
      ),
    ).toBe("CURSOR_EXPIRED");
    const fresh = await bounded.listFiles({ path: "c", recursive: false, limit: 1 });
    const freshToken = fresh.continuationToken as string;
    expect(await code(bounded.glob({ pattern: "*", directory: "c", limit: 1, continuationToken: freshToken }))).toBe(
      "CURSOR_INVALID",
    );
    now = 1000;
    expect(
      await code(bounded.listFiles({ path: "c", recursive: false, limit: 1, continuationToken: freshToken })),
    ).toBe("CURSOR_EXPIRED");
  });
});

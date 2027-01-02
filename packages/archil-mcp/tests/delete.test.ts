/**
 * Exercises delete_files against the in-memory fake object API, whose
 * DeleteObjects answers success for keys it leaves alone, as the live service
 * does: completeness must come from the listing, never from that answer.
 *
 * @summary Unit tests for delete_files: refusals, batching, verification, conflicts and early stops
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, type Limits } from "../src/config.js";
import { DELETE_BATCH_KEYS } from "../src/delete.js";
import { DomainError } from "../src/errors.js";
import { type FileToolOptions, FileTools } from "../src/files.js";
import { ObjectClient } from "../src/object-client.js";
import { renderResult } from "../src/response-text.js";
import { resultBytes } from "../src/result-budget.js";
import { TokenCodec } from "../src/tokens.js";
import { FakeS3 } from "./helpers/fake-s3.js";

let s3: FakeS3;

function tools(options: FileToolOptions = {}, budgetMs = 30_000, limits: Partial<Limits> = {}): FileTools {
  const objects = new ObjectClient({
    baseUrl: s3.baseUrl,
    diskId: s3.diskId,
    apiKey: "key-test",
    operationBudgetMs: budgetMs,
  });
  return new FileTools(objects, { ...DEFAULT_LIMITS, ...limits }, new TokenCodec(), options);
}

async function remove(
  paths: string[],
  extra: { recursive?: boolean; dryRun?: boolean } = {},
  files = tools(),
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return files.deleteFiles({ paths, recursive: false, dryRun: false, ...extra }, signal);
}

async function errorOf(promise: Promise<unknown>): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("expected a DomainError");
}

const keys = (): string[] => [...s3.objects.keys(), ...s3.special].sort();
const deletes = () => s3.requestsFor("POST");

beforeEach(async () => {
  s3 = new FakeS3();
  await s3.start();
});
afterEach(async () => {
  await s3.stop();
});

describe("delete_files refusals", () => {
  it("checks every path before deleting anything", async () => {
    s3.put("a.txt", "x");
    s3.put("dir/b.txt", "x");
    s3.special.add("link");
    const cases: [string[], string][] = [
      [["a.txt", "."], "INVALID_ARGUMENT"],
      [["a.txt", "dir/.."], "INVALID_ARGUMENT"],
      [["a.txt", ".archil/x"], "RESERVED_PATH"],
      [["a.txt", "/etc/passwd"], "UNSUPPORTED_PATH"],
      [["a.txt", "dir"], "IS_DIRECTORY"],
      [["a.txt", "link/inside"], "SYMLINK_NOT_FOLLOWED"],
      [["a.txt", "link/"], "SYMLINK_NOT_FOLLOWED"],
      [["dir", "a.txt/"], "NOT_DIRECTORY"],
    ];
    for (const [paths, code] of cases) expect((await errorOf(remove(paths))).code, paths.join()).toBe(code);
    expect(deletes()).toEqual([]);
  });

  it("fails as a whole when the service denies the first request", async () => {
    s3.put("a.txt", "x");
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "POST") return false;
      response.writeHead(403);
      response.end("<Error><Code>AccessDenied</Code></Error>");
      return true;
    };
    expect((await errorOf(remove(["a.txt"]))).code).toBe("PROVIDER_REJECTED");
    expect(keys()).toEqual(["a.txt"]);
  });
});

describe("delete_files", () => {
  it("deletes files, links and trees, leaves siblings sharing the prefix, and reports missing paths", async () => {
    for (const key of ["foo/a", "foo/sub/deep/b", "foobar/keep", "foo.txt", "one.txt", "one.txt.bak"]) s3.put(key, "x");
    s3.mkdir("foo/empty");
    s3.special.add("foo/link");
    s3.special.add("link");
    const result = await remove(["foo", "foo/sub", "one.txt", "link", "gone"], { recursive: true });
    expect(keys()).toEqual(["foo.txt", "foobar/", "foobar/keep", "one.txt.bak"]);
    expect(result).toMatchObject({ complete: true, files: 5, directories: 4, targetCount: 4 });
    expect(renderResult(result)).toBe(
      "Deleted 5 files and links and 4 directories; confirmed by listing\nDid not exist: /mnt/archil/gone\nGone: /mnt/archil/foo, /mnt/archil/one.txt, /mnt/archil/link",
    );
    expect(await remove(["foo", "one.txt"], { recursive: true })).toMatchObject({ complete: true, files: 0 });
  });

  it("counts without deleting in a dry run", async () => {
    for (let index = 0; index < 1200; index++) s3.objects.set(`d/f${index}`, { body: Buffer.alloc(0), mode: null });
    s3.mkdir("d/e");
    const result = await remove(["d", "gone"], { recursive: true, dryRun: true });
    expect(result).toMatchObject({ complete: true, dryRun: true, files: 1200, directories: 2 });
    expect(renderResult(result)).toContain("Dry run, nothing deleted: 1200 files and links and 2 directories");
    expect(deletes()).toEqual([]);
  });

  it("sends parallel bounded batches across listing pages", async () => {
    for (let index = 0; index < 2350; index++)
      s3.objects.set(`d/s${index % 7}/f${index}`, { body: Buffer.alloc(0), mode: null });
    let open = 0;
    let most = 0;
    s3.latency = (recorded) => {
      if (recorded.method !== "POST") return 0;
      most = Math.max(most, ++open);
      setTimeout(() => open--, 20);
      return 20;
    };
    expect(await remove(["d"], { recursive: true })).toMatchObject({ complete: true, files: 2350 });
    expect(keys()).toEqual([]);
    expect(deletes()).toHaveLength(Math.ceil(2350 / DELETE_BATCH_KEYS));
    expect(most).toBeGreaterThan(4);
  });

  it("keeps file names with markup, control and non-ASCII characters intact", async () => {
    const odd = ["a&b<c>\"d'", "cr\rx", "nl\nx", "ctl\u0001x", " lead trail ", "pct%20+x", "é😀"];
    for (const name of odd) s3.put(`odd/${name}`, "x");
    s3.put("odd2", "keep");
    expect(await remove(["odd"], { recursive: true })).toMatchObject({ complete: true, files: odd.length });
    expect(keys()).toEqual(["odd2"]);
  });

  it("takes files that appear while it runs in another pass", async () => {
    s3.put("d/a", "x");
    s3.intercept = (_request, _response, recorded) => {
      if (recorded.method === "POST" && deletes().length === 1) s3.put("d/late", "x");
      return false;
    };
    expect(await remove(["d"], { recursive: true })).toMatchObject({ complete: true, files: 2 });
    expect(keys()).toEqual([]);
  });
});

describe("delete_files that cannot finish", () => {
  it("does not believe an accepted delete of a directory holding a file no listing shows", async () => {
    s3.put("d/in/a", "x");
    s3.hidden.add("d/in/bad\uFFFD");
    const result = await remove(["d"], { recursive: true });
    expect(result).toMatchObject({
      complete: false,
      files: 1,
      directories: 0,
      remaining: { count: 2, unexplained: true },
    });
    const text = renderResult(result);
    expect(text).toMatch(/^Incomplete: deleted 1 file or link/u);
    expect(text).toContain("not UTF-8");
  });

  it("deletes around another client's checkout and names the holder", async () => {
    s3.put("d/free", "x");
    s3.put("d/held/a", "x");
    s3.held.add("d/held/");
    const describeHolders = async () => ({
      holders: [{ executionId: "exe-1", label: "build", status: "running" as const, runningSeconds: 5, own: true }],
      otherClients: 0,
    });
    const result = await remove(["d"], { recursive: true }, tools({ describeHolders }));
    expect(keys()).toEqual(["d/", "d/held/", "d/held/a"]);
    expect(result).toMatchObject({ complete: false, files: 1, failures: [{ code: "DELEGATION_CONFLICT", count: 2 }] });
    expect(renderResult(result)).toContain("exe-1");
    const refused = await errorOf(remove(["d/held"], { recursive: true }, tools({ describeHolders })));
    expect(refused.code).toBe("DELEGATION_CONFLICT");
    expect(refused.message).toContain("Nothing was deleted");
  });

  it("resends a batch after a temporary failure", async () => {
    s3.put("a", "x");
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "POST" || deletes().length > 1) return false;
      response.writeHead(503);
      response.end();
      return true;
    };
    expect(await remove(["a"])).toMatchObject({ complete: true, files: 1 });
    expect(deletes()).toHaveLength(2);
  });

  it("settles an unanswered delete from the listing and stops sending", async () => {
    for (let index = 0; index < 3000; index++) s3.objects.set(`d/f${index}`, { body: Buffer.alloc(0), mode: null });
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "POST") return false;
      response.destroy();
      return true;
    };
    const result = await remove(["d"], { recursive: true });
    expect(result).toMatchObject({ complete: false, stoppedBy: "error", files: 0 });
    expect(renderResult(result)).toContain("same call again");
    expect(deletes().length).toBeLessThan(90);
  });

  it("stops at the budget with what it did, and the same call continues", async () => {
    for (let index = 0; index < 4000; index++) s3.objects.set(`d/f${index}`, { body: Buffer.alloc(0), mode: null });
    s3.latency = (recorded) => (recorded.method === "POST" ? 400 : 0);
    const result = await remove(["d"], { recursive: true }, tools({}, 1000));
    expect(result).toMatchObject({ complete: false, stoppedBy: "budget" });
    expect(result.files).toBeGreaterThan(0);
    expect(renderResult(result)).toContain("same call again to continue");
    s3.latency = undefined;
    expect(await remove(["d"], { recursive: true })).toMatchObject({ complete: true });
    expect(keys()).toEqual([]);
  });

  it("sends nothing after a cancellation", async () => {
    s3.put("d/a", "x");
    const result = await remove(["d"], { recursive: true }, tools(), AbortSignal.abort());
    expect(result).toMatchObject({ complete: false, stoppedBy: "cancelled", files: 0 });
    expect(deletes()).toEqual([]);
    expect(keys()).toEqual(["d/", "d/a"]);
  });

  it("fits a result with many long paths into the smallest result limit", async () => {
    const paths = Array.from({ length: 100 }, (_, index) => `${"长".repeat(300)}${index}`);
    for (const path of paths) s3.put(path, "x");
    const result = await remove(paths, {}, tools({}, 30_000, { resultBytes: 4096 }));
    expect(result).toMatchObject({ complete: true, files: 100, targetCount: 100 });
    expect(resultBytes(result)).toBeLessThanOrEqual(4096);
    expect(renderResult(result)).toMatch(/\d+ more paths not shown/u);
  });
});

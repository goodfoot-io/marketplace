import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DomainError } from "../src/errors.js";
import { ObjectClient, OperationBudget, parseListing } from "../src/object-client.js";
import { FakeS3 } from "./helpers/fake-s3.js";

let s3: FakeS3;
let client: ObjectClient;
beforeEach(async () => {
  s3 = new FakeS3();
  await s3.start();
  client = new ObjectClient({ baseUrl: s3.baseUrl, diskId: s3.diskId, apiKey: "key-test", operationBudgetMs: 5000 });
});
afterEach(async () => {
  await s3.stop();
});

async function failure(promise: Promise<unknown>): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("expected a DomainError");
}

describe("ObjectClient", () => {
  it("reads, heads, writes with an octal mode, lists and deletes", async () => {
    await client.put("dir/a b/é.txt", Buffer.from("hello"), 0o640);
    expect(s3.objects.get("dir/a b/é.txt")?.mode).toBe("640");
    expect(s3.requestsFor("PUT")[0]?.path).toBe(`/${s3.diskId}/dir/a%20b/%C3%A9.txt`);
    expect(s3.requestsFor("PUT")[0]?.headers.authorization).toBe("Bearer key-test");
    const read = await client.getBounded("dir/a b/é.txt", 10);
    expect(read.kind).toBe("ok");
    if (read.kind === "ok") {
      expect(Buffer.from(read.bytes).toString()).toBe("hello");
      expect(read.metadata).toEqual({
        sizeBytes: 5,
        etag: "etag-5",
        contentType: "application/octet-stream",
        lastModified: "2026-12-09T01:21:33.000Z",
      });
    }
    expect(await client.head("dir/a b/é.txt")).toMatchObject({ sizeBytes: 5, etag: "etag-5" });
    expect(await client.head("missing")).toBeNull();
    expect(await client.getBounded("missing", 10)).toEqual({ kind: "notFound" });
    const page = await client.list({ prefix: "dir/", delimiter: true });
    expect(page.objects.map((object) => object.key)).toEqual(["dir/"]);
    expect(page.commonPrefixes).toEqual(["dir/a b/"]);
    await client.delete("dir/a b/é.txt");
    await client.delete("dir/a b/é.txt");
    expect(s3.objects.has("dir/a b/é.txt")).toBe(false);
  });

  it("refuses content over the bound by declared length without partial content", async () => {
    s3.put("big", Buffer.alloc(100, 1));
    expect(await client.getBounded("big", 99)).toEqual({ kind: "tooLarge", sizeBytes: 100 });
    expect((await client.getBounded("big", 100)).kind).toBe("ok");
  });

  it("aborts a streamed body without a length once it exceeds the bound", async () => {
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "GET") return false;
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.write(Buffer.alloc(64, 1));
      response.write(Buffer.alloc(64, 1));
      response.end(Buffer.alloc(64, 1));
      return true;
    };
    expect(await client.getBounded("chunked", 100)).toEqual({ kind: "tooLarge", sizeBytes: null });
  });

  it("never follows a redirect with the credential", async () => {
    s3.intercept = (_request, response, recorded) => {
      if (recorded.path.includes("redirected")) return false;
      response.writeHead(307, { location: `${s3.baseUrl}/redirected/x` });
      response.end();
      return true;
    };
    const error = await failure(client.getBounded("x", 10));
    expect(error.code).toBe("PROVIDER_REJECTED");
    expect(error.message).toContain("redirect");
    expect(s3.requests.some((entry) => entry.path.includes("redirected"))).toBe(false);
  });

  it("retries transient read failures", async () => {
    s3.put("flaky", "ok");
    let failures = 2;
    s3.intercept = (_request, response) => {
      if (failures === 0) return false;
      failures--;
      response.writeHead(503, { "content-type": "application/xml" });
      response.end("<Error><Code>SlowDown</Code><Message>busy</Message></Error>");
      return true;
    };
    const read = await client.getBounded("flaky", 10);
    expect(read.kind).toBe("ok");
    expect(s3.requestsFor("GET")).toHaveLength(3);
  });

  it("reports persistent read failures as unavailable", async () => {
    s3.intercept = (_request, response) => {
      response.writeHead(500);
      response.end();
      return true;
    };
    const error = await failure(client.head("x"));
    expect(error.code).toBe("RESOURCE_UNAVAILABLE");
    expect(error.context.retryable).toBeUndefined();
    expect(s3.requestsFor("HEAD")).toHaveLength(3);
  });

  it("reports an ambiguous write as unknown and never retries it", async () => {
    s3.intercept = (_request, response) => {
      response.writeHead(502);
      response.end();
      return true;
    };
    expect((await failure(client.put("a", Buffer.from("x"), 0o644))).code).toBe("OUTCOME_UNKNOWN");
    expect(s3.requestsFor("PUT")).toHaveLength(1);
    s3.intercept = (request) => {
      request.socket.destroy();
      return true;
    };
    expect((await failure(client.put("b", Buffer.from("x"), 0o644))).code).toBe("OUTCOME_UNKNOWN");
    expect(s3.requestsFor("PUT")).toHaveLength(2);
  });

  it("maps provider refusals to the error contract", async () => {
    const denied = new ObjectClient({ baseUrl: s3.baseUrl, diskId: s3.diskId, apiKey: "key-wrong" });
    expect((await failure(denied.getBounded("a", 10))).code).toBe("PROVIDER_REJECTED");
    s3.special.add("link");
    expect((await failure(client.getBounded("link", 10))).code).toBe("UNSUPPORTED_FILE_TYPE");
    expect((await failure(client.put(".archil/x", Buffer.from("x"), 0o644))).code).toBe("RESERVED_PATH");
    s3.mkdir("dir");
    expect((await failure(client.put("dir", Buffer.from("x"), 0o644))).code).toBe("IS_DIRECTORY");
    s3.intercept = (_request, response) => {
      response.writeHead(401, { "content-type": "application/xml" });
      response.end("<Error><Code>Unauthorized</Code><Message>no</Message></Error>");
      return true;
    };
    expect((await failure(client.list({ prefix: "", delimiter: true }))).code).toBe("PROVIDER_REJECTED");
  });

  it("maps a delegation conflict without forcing a checkout", async () => {
    s3.intercept = (_request, response) => {
      response.writeHead(409, { "content-type": "application/xml" });
      response.end("<Error><Code>DelegationConflict</Code><Message>held by a mounted client</Message></Error>");
      return true;
    };
    expect((await failure(client.getBounded("a", 10))).code).toBe("DELEGATION_CONFLICT");
    expect((await failure(client.put("a", Buffer.from("x"), 0o644))).code).toBe("DELEGATION_CONFLICT");
    expect(s3.requests).toHaveLength(2);
  });

  it("times out a read that exhausts the operation budget, without retrying past it", async () => {
    const slow = new ObjectClient({
      baseUrl: s3.baseUrl,
      diskId: s3.diskId,
      apiKey: "key-test",
      operationBudgetMs: 300,
    });
    s3.intercept = () => true; // never answer
    const started = Date.now();
    const error = await failure(slow.head("x"));
    expect(error.code).toBe("FILE_OPERATION_TIMEOUT");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(s3.requestsFor("HEAD")).toHaveLength(1);
  });

  it("shares one budget across the requests of an operation", async () => {
    s3.put("a", "x");
    const budget = new OperationBudget(400);
    await client.head("a", budget);
    s3.intercept = () => true;
    expect((await failure(client.list({ prefix: "", delimiter: true, budget }))).code).toBe("FILE_OPERATION_TIMEOUT");
    expect((await failure(client.head("a", budget))).code).toBe("FILE_OPERATION_TIMEOUT");
    expect(s3.requestsFor("HEAD")).toHaveLength(1);
  });

  it("reports a write that outlives the budget as unknown, and sends nothing once it is spent", async () => {
    const slow = new ObjectClient({
      baseUrl: s3.baseUrl,
      diskId: s3.diskId,
      apiKey: "key-test",
      operationBudgetMs: 300,
    });
    s3.intercept = () => true;
    expect((await failure(slow.put("a", Buffer.from("x"), 0o644))).code).toBe("OUTCOME_UNKNOWN");
    let now = 0;
    const spent = new OperationBudget(10, () => now);
    now = 10;
    expect((await failure(slow.put("b", Buffer.from("x"), 0o644, spent))).code).toBe("FILE_OPERATION_TIMEOUT");
    expect(s3.requestsFor("PUT")).toHaveLength(1);
  });

  it("does not leak the credential into error messages", async () => {
    s3.intercept = (_request, response) => {
      response.writeHead(400, { "content-type": "application/xml" });
      response.end("<Error><Code>Bad</Code><Message>token key-abcdefghijklmnop rejected</Message></Error>");
      return true;
    };
    const error = await failure(client.getBounded("a", 10));
    expect(error.message).not.toContain("key-abcdefghijklmnop");
  });
});

describe("parseListing", () => {
  it("decodes entities, sizes, prefixes and continuation", () => {
    const page = parseListing(
      `<ListBucketResult><Prefix/><IsTruncated>true</IsTruncated><Contents><Key>a &amp; b/&lt;c&gt;&#x41;&#66;&quot;&apos;</Key><LastModified>2026-12-09T01:21:33.000Z</LastModified><ETag>&quot;abc&quot;</ETag><Size>12</Size></Contents><CommonPrefixes><Prefix>d&amp;e/</Prefix></CommonPrefixes><NextContinuationToken>tok&amp;1</NextContinuationToken></ListBucketResult>`,
    );
    expect(page).toEqual({
      objects: [{ key: `a & b/<c>AB"'`, sizeBytes: 12, etag: "abc", lastModified: "2026-12-09T01:21:33.000Z" }],
      commonPrefixes: ["d&e/"],
      isTruncated: true,
      nextContinuationToken: "tok&1",
    });
    expect(parseListing("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>")).toEqual({
      objects: [],
      commonPrefixes: [],
      isTruncated: false,
      nextContinuationToken: null,
    });
  });

  it("round-trips keys escaped by the fake service", async () => {
    const s3 = new FakeS3();
    await s3.start();
    try {
      s3.put(`odd & <name> "q" 'a'.txt`, "x");
      const client = new ObjectClient({ baseUrl: s3.baseUrl, diskId: s3.diskId, apiKey: "key-test" });
      const page = await client.list({ prefix: "", delimiter: false });
      expect(page.objects.map((object) => object.key)).toEqual([`odd & <name> "q" 'a'.txt`]);
    } finally {
      await s3.stop();
    }
  });
});

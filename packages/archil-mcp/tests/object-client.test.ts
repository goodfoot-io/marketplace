/**
 * Runs the object API client against a local fake S3: streaming transfers, status-to-error mapping, read retries, verified write settlement, the operation budget and listing parsing.
 *
 * @summary Unit tests for the bounded object API client
 */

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

async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
  return Buffer.from(await new Response(stream).arrayBuffer()).toString("utf8");
}

describe("ObjectClient transfers", () => {
  const signal = (): AbortSignal => AbortSignal.timeout(5000);

  it("puts bytes or a stream with mode and length, and honours If-None-Match", async () => {
    expect(await client.putObject("a", Buffer.from("abc"), { mode: 0o750, signal: signal() })).toEqual({
      kind: "written",
      etag: "etag-3",
    });
    expect(s3.objects.get("a")?.mode).toBe("750");
    const parts = [Buffer.from("de"), Buffer.from("f")];
    const stream = (): ReadableStream<Uint8Array> =>
      new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(new Uint8Array(part));
          controller.close();
        },
      });
    await client.putObject("s", { length: 3, stream }, { mode: 0o644, signal: signal() });
    expect(s3.objects.get("s")?.body.toString()).toBe("def");
    expect(s3.requestsFor("PUT", `/${s3.diskId}/s`)[0]?.headers["content-length"]).toBe("3");
    expect(
      await client.putObject("a", Buffer.from("zz"), { mode: 0o644, signal: signal(), ifNoneMatch: true }),
    ).toEqual({ kind: "exists" });
    expect(s3.objects.get("a")?.body.toString()).toBe("abc");
    expect(s3.requestsFor("PUT", `/${s3.diskId}/a`)[1]?.headers["if-none-match"]).toBe("*");
  });

  it("reports a write to a path under a file as NOT_DIRECTORY", async () => {
    s3.put("f", "x");
    const error = await failure(client.put("f/child", Buffer.from("y"), 0o644));
    expect(error.code).toBe("NOT_DIRECTORY");
    // The provider's own text names a key relative to the wrong root, so it is not repeated.
    expect(error.message).toBe(
      "A file or symbolic link already exists where /mnt/archil/f/child needs a parent directory.",
    );
    expect(error.recovery).toContain("remove what blocks it");
  });

  it("marks transport failures of a stream put as retryable unknown outcomes", async () => {
    s3.intercept = (request) => {
      request.socket.destroy();
      return true;
    };
    const error = await failure(client.putObject("a", Buffer.from("x"), { mode: 0o644, signal: signal() }));
    expect(error.code).toBe("OUTCOME_UNKNOWN");
    expect(error.context.retryable).toBe(true);
  });

  it("sends the configured owner on every request that creates a file, and no owner by default", async () => {
    const owned = new ObjectClient({
      baseUrl: s3.baseUrl,
      diskId: s3.diskId,
      apiKey: "key-test",
      owner: { uid: 1000, gid: 1001 },
    });
    await owned.put("own/file.txt", Buffer.from("x"), 0o640);
    await owned.putObject("own/dir/", new Uint8Array(0), { mode: 0o755, signal: signal() });
    const id = await owned.createMultipartUpload("own/big", 0o600, signal());
    const etag = await owned.uploadPart("own/big", id, 1, Buffer.from("part"), signal());
    await owned.completeMultipartUpload("own/big", id, [{ partNumber: 1, etag }], { signal: signal() });
    const creating = [...s3.requestsFor("PUT").filter((request) => !request.query.has("partNumber"))];
    creating.push(...s3.requestsFor("POST").filter((request) => request.query.has("uploads")));
    expect(creating).toHaveLength(3);
    for (const request of creating)
      expect(request.headers).toMatchObject({ "x-archil-uid": "1000", "x-archil-gid": "1001" });
    // Parts and the completion carry no owner: Archil takes it from CreateMultipartUpload.
    const others = [
      ...s3.requestsFor("PUT").filter((request) => request.query.has("partNumber")),
      ...s3.requestsFor("POST").filter((request) => request.query.has("uploadId")),
    ];
    expect(others).toHaveLength(2);
    for (const request of others) expect(request.headers).not.toHaveProperty("x-archil-uid");

    s3.requests.length = 0;
    await client.put("plain.txt", Buffer.from("x"), 0o644);
    await client.createMultipartUpload("plain-big", 0o644, signal());
    expect(s3.requests).toHaveLength(2);
    for (const request of s3.requests) {
      expect(request.headers).not.toHaveProperty("x-archil-uid");
      expect(request.headers).not.toHaveProperty("x-archil-gid");
      expect(request.headers).toHaveProperty("x-archil-mode");
    }
  });

  it("runs the multipart protocol: create with mode, parts, complete, abort", async () => {
    const id = await client.createMultipartUpload("big", 0o640, signal());
    const first = await client.uploadPart("big", id, 1, Buffer.from("hello "), signal());
    const second = await client.uploadPart("big", id, 2, Buffer.from("world"), signal());
    expect(first).toBe('"part-1-6"');
    const done = await client.completeMultipartUpload(
      "big",
      id,
      [
        { partNumber: 1, etag: first },
        { partNumber: 2, etag: second },
      ],
      { signal: signal() },
    );
    expect(done).toEqual({ kind: "written", etag: "etag-11-2" });
    expect(s3.objects.get("big")).toMatchObject({ mode: "640" });
    expect(s3.objects.get("big")?.body.toString()).toBe("hello world");
    const completion = s3.requestsFor("POST").at(-1);
    expect(completion?.query.get("uploadId")).toBe(id);
    expect(
      await client.completeMultipartUpload("big", id, [{ partNumber: 1, etag: first }], { signal: signal() }),
    ).toEqual({ kind: "noSuchUpload" });

    const other = await client.createMultipartUpload("gone", 0o644, signal());
    await client.abortMultipartUpload("gone", other, signal());
    expect(s3.uploads.has(other)).toBe(false);
    await client.abortMultipartUpload("gone", other, signal());
  });

  it("completes with If-None-Match and reports an existing target", async () => {
    s3.put("big", "old");
    const id = await client.createMultipartUpload("big", 0o644, signal());
    const etag = await client.uploadPart("big", id, 1, Buffer.from("new"), signal());
    expect(
      await client.completeMultipartUpload("big", id, [{ partNumber: 1, etag }], {
        signal: signal(),
        ifNoneMatch: true,
      }),
    ).toEqual({ kind: "exists" });
    expect(s3.objects.get("big")?.body.toString()).toBe("old");
  });

  it("treats an <Error> inside a 200 completion as a retryable unknown outcome", async () => {
    s3.intercept = (request, response) => {
      if (request.method !== "POST") return false;
      response.writeHead(200, { "content-type": "application/xml" });
      response.end("<Error><Code>InternalError</Code><Message>try again</Message></Error>");
      return true;
    };
    const error = await failure(
      client.completeMultipartUpload("k", "upload-9", [{ partNumber: 1, etag: '"e"' }], { signal: signal() }),
    );
    expect(error.code).toBe("OUTCOME_UNKNOWN");
    expect(error.context.retryable).toBe(true);
  });

  it("opens reads with ranges and ETag pins", async () => {
    s3.put("a", "0123456789");
    const whole = await client.openRead("a", { signal: signal() });
    expect(whole).toMatchObject({ kind: "ok", offset: 0, totalBytes: 10, etag: "etag-10" });
    if (whole.kind === "ok") expect(await text(whole.body)).toBe("0123456789");
    const tail = await client.openRead("a", { signal: signal(), offset: 4, ifMatch: "etag-10" });
    expect(tail).toMatchObject({ kind: "ok", offset: 4, totalBytes: 10 });
    if (tail.kind === "ok") expect(await text(tail.body)).toBe("456789");
    const ranged = s3.requestsFor("GET").at(-1);
    expect(ranged?.headers.range).toBe("bytes=4-");
    expect(ranged?.headers["if-match"]).toBe('"etag-10"');
    expect(await client.openRead("a", { signal: signal(), offset: 4, ifMatch: "etag-3" })).toEqual({
      kind: "changed",
    });
    expect(await client.openRead("missing", { signal: signal() })).toEqual({ kind: "notFound" });
    s3.special.add("link");
    expect((await failure(client.openRead("link", { signal: signal() }))).code).toBe("UNSUPPORTED_FILE_TYPE");
  });
});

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

  it("streams a body into a sink that may stop early, with the declared size", async () => {
    s3.put("lines", "a\nb\nc\n");
    const seen: string[] = [];
    const whole = await client.readStream("lines", client.budget(), (declared) => ({
      write: (chunk) => {
        seen.push(Buffer.from(chunk).toString());
        return true;
      },
      finish: (complete) => ({ declared, complete }),
    }));
    expect(whole).toMatchObject({
      kind: "ok",
      value: { declared: 6, complete: true },
      sizeBytes: 6,
      complete: true,
      metadata: { etag: "etag-6" },
    });
    expect(seen.join("")).toBe("a\nb\nc\n");
    const stopped = await client.readStream("lines", client.budget(), () => ({
      write: () => false,
      finish: (complete) => complete,
    }));
    expect(stopped).toMatchObject({ kind: "ok", value: false, complete: false, sizeBytes: 6 });
    expect(await client.readStream("missing", client.budget(), () => ({ write: () => true, finish: () => 0 }))).toEqual(
      { kind: "notFound" },
    );
  });

  it("reports no size for an undeclared body that was not read to the end", async () => {
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "GET") return false;
      response.writeHead(200, { "content-type": "application/octet-stream", etag: '"e"' });
      response.write(Buffer.alloc(64, 1));
      response.end(Buffer.alloc(64, 1));
      return true;
    };
    const stopped = await client.readStream("chunked", client.budget(), () => ({
      write: () => false,
      finish: () => null,
    }));
    expect(stopped).toMatchObject({ kind: "ok", sizeBytes: null, complete: false });
    const whole = await client.readStream("chunked", client.budget(), () => ({
      write: () => true,
      finish: () => null,
    }));
    expect(whole).toMatchObject({ kind: "ok", sizeBytes: 128, complete: true });
  });

  it("retries a stream from the start with a fresh sink", async () => {
    s3.put("flaky", "abc");
    let failures = 1;
    s3.intercept = (_request, response) => {
      if (failures === 0) return false;
      failures--;
      response.writeHead(503);
      response.end();
      return true;
    };
    let sinks = 0;
    const read = await client.readStream("flaky", client.budget(), () => {
      sinks++;
      let text = "";
      return {
        write: (chunk) => {
          text += Buffer.from(chunk).toString();
          return true;
        },
        finish: () => text,
      };
    });
    expect(read).toMatchObject({ kind: "ok", value: "abc" });
    expect(sinks).toBe(1);
    expect(s3.requestsFor("GET")).toHaveLength(2);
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

  it("maps a write refused by an active checkout delegation to DELEGATION_CONFLICT", async () => {
    s3.intercept = (_request, response) => {
      response.writeHead(409, { "content-type": "application/xml" });
      response.end(
        "<Error><Code>OperationAborted</Code><Message>The path /lock cannot be written because another client holds a write delegation. Release the delegation before retrying.</Message></Error>",
      );
      return true;
    };
    const error = await failure(client.put("lock/new.txt", Buffer.from("x"), 0o644));
    expect(error.code).toBe("DELEGATION_CONFLICT");
    expect(error.message).toContain("write delegation");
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
    // A timer may fire a millisecond before Date.now reaches its deadline, which would leave the
    // budget 1 ms that the next request could still use; skewing the clock once the list has
    // timed out makes "spent" exact instead of racing the timer.
    let skewMs = 0;
    const budget = new OperationBudget(400, () => Date.now() + skewMs);
    await client.head("a", budget);
    s3.intercept = () => true;
    expect((await failure(client.list({ prefix: "", delimiter: true, budget }))).code).toBe("FILE_OPERATION_TIMEOUT");
    skewMs = 50;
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

describe("ranged tail reads", () => {
  const budget = (): OperationBudget => new OperationBudget(5000);

  it("reads a suffix with the size from Content-Range, and the whole object when it is shorter", async () => {
    s3.put("log", "0123456789");
    const tail = await client.readTail("log", 4, budget());
    expect(tail).toMatchObject({ kind: "ok", start: 6, totalBytes: 10 });
    expect(tail.kind === "ok" && Buffer.from(tail.bytes).toString()).toBe("6789");
    expect(tail.kind === "ok" && tail.metadata.etag).toBe("etag-10");
    expect(s3.requestsFor("GET")[0]?.headers.range).toBe("bytes=-4");
    const all = await client.readTail("log", 100, budget());
    expect(all).toMatchObject({ kind: "ok", start: 0, totalBytes: 10 });
    expect(all.kind === "ok" && all.bytes.byteLength).toBe(10);
  });

  it("reads a bounded slice", async () => {
    s3.put("log", "0123456789");
    const slice = await client.readSlice("log", 2, 5, budget());
    expect(slice).toMatchObject({ kind: "ok", start: 2, totalBytes: 10 });
    expect(slice.kind === "ok" && Buffer.from(slice.bytes).toString()).toBe("234");
    expect(s3.requestsFor("GET")[0]?.headers.range).toBe("bytes=2-4");
  });

  it("reads 416 as an empty object and 404 as not found", async () => {
    s3.put("empty", "");
    expect(await client.readTail("empty", 10, budget())).toMatchObject({ kind: "ok", start: 0, totalBytes: 0 });
    s3.put("short", "abc");
    // A 416 that names the object's size reports it.
    expect(await client.readSlice("short", 5, 8, budget())).toMatchObject({ kind: "ok", start: 5, totalBytes: 3 });
    expect(await client.readTail("missing", 10, budget())).toEqual({ kind: "notFound" });
    expect(await client.readSlice("missing", 0, 10, budget())).toEqual({ kind: "notFound" });
  });

  it("reads the whole-body answer to a slice past the end as the object's size, without its body", async () => {
    s3.pastEndWholeBody = true;
    s3.put("short", "abc");
    const slice = await client.readSlice("short", 5, 8, budget());
    expect(slice).toMatchObject({ kind: "ok", start: 5, totalBytes: 3 });
    expect(slice.kind === "ok" && slice.bytes.byteLength).toBe(0);
  });

  it("refuses a 200 longer than the requested span, cancelling its body", async () => {
    s3.put("big", Buffer.alloc(64 * 1024, 0x61));
    s3.intercept = (request, response) => {
      if (request.headers.range === undefined) return false;
      response.writeHead(200, { "content-length": String(64 * 1024), etag: '"e"' });
      response.end(Buffer.alloc(64 * 1024, 0x61));
      return true;
    };
    expect((await failure(client.readTail("big", 10, budget()))).code).toBe("PROVIDER_REJECTED");
    expect((await failure(client.readSlice("big", 100, 110, budget()))).code).toBe("PROVIDER_REJECTED");
    // A 200 is the whole object, so a short one still answers a suffix or a slice from byte 0.
    s3.put("small", "abc");
    s3.intercept = (request, response) => {
      if (request.headers.range === undefined) return false;
      response.writeHead(200, { "content-length": "3", etag: '"e"' });
      response.end("abc");
      return true;
    };
    expect(await client.readTail("small", 10, budget())).toMatchObject({ kind: "ok", start: 0, totalBytes: 3 });
    expect(await client.readSlice("small", 0, 3, budget())).toMatchObject({ kind: "ok", start: 0, totalBytes: 3 });
  });

  it("refuses a 206 that covers less than the range asked of a larger object", async () => {
    s3.put("big", Buffer.alloc(100, 0x61));
    s3.intercept = (request, response) => {
      if (request.headers.range === undefined) return false;
      // Bytes 10-14 of 100, whichever range was asked.
      response.writeHead(206, { "content-length": "5", "content-range": "bytes 10-14/100", etag: '"e"' });
      response.end("aaaaa");
      return true;
    };
    expect((await failure(client.readSlice("big", 10, 20, budget()))).code).toBe("PROVIDER_REJECTED");
    s3.intercept = (request, response) => {
      if (request.headers.range === undefined) return false;
      response.writeHead(206, { "content-length": "5", "content-range": "bytes 90-94/100", etag: '"e"' });
      response.end("aaaaa");
      return true;
    };
    expect((await failure(client.readTail("big", 10, budget()))).code).toBe("PROVIDER_REJECTED");
  });

  it("retries a transient failure", async () => {
    s3.put("log", "0123456789");
    let failures = 2;
    s3.intercept = (_request, response) => {
      if (failures === 0) return false;
      failures--;
      response.writeHead(503, { "content-type": "application/xml" });
      response.end("<Error><Code>SlowDown</Code><Message>busy</Message></Error>");
      return true;
    };
    expect(await client.readTail("log", 3, budget())).toMatchObject({ kind: "ok", start: 7 });
    expect(s3.requestsFor("GET")).toHaveLength(3);
  });

  it("reports a symbolic link or special file as UNSUPPORTED_FILE_TYPE", async () => {
    s3.special.add("link");
    const error = await failure(client.readTail("link", 10, budget()));
    expect(error.code).toBe("UNSUPPORTED_FILE_TYPE");
    expect(error.message).toContain("symbolic link or special file");
  });
});

describe("verified write settlement", () => {
  it("reports success when a 503 write's bytes did land", async () => {
    let failed = false;
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "PUT" || failed) return false;
      failed = true;
      s3.put("a", "x");
      response.writeHead(503, { "content-type": "application/xml", "retry-after": "1" });
      response.end("<Error><Code>ServiceUnavailable</Code><Message>busy</Message></Error>");
      return true;
    };
    expect(await client.put("a", Buffer.from("x"), 0o644)).toEqual({ etag: "etag-1" });
    expect(s3.requestsFor("PUT")).toHaveLength(1);
    expect(s3.requestsFor("GET")).toHaveLength(1);
  });

  it("verifies a 503 and resends once when the write did not apply", async () => {
    let puts = 0;
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "PUT") return false;
      puts++;
      if (puts > 1) return false;
      response.writeHead(503, { "content-type": "application/xml", "retry-after": "0" });
      response.end("<Error><Code>SlowDown</Code><Message>busy</Message></Error>");
      return true;
    };
    expect(await client.put("a", Buffer.from("x"), 0o644)).toEqual({ etag: "etag-1" });
    expect(puts).toBe(2);
    expect(s3.objects.get("a")?.body.toString()).toBe("x");
    expect(
      s3.requests
        .filter((request) => request.method === "PUT" || request.method === "GET")
        .map((request) => request.method),
    ).toEqual(["PUT", "GET", "PUT"]);
  });

  it("honors Retry-After before resending a write proven not applied", async () => {
    let first: number | undefined;
    let second: number | undefined;
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "PUT") return false;
      if (first === undefined) {
        first = Date.now();
        response.writeHead(503, { "content-type": "application/xml", "retry-after": "1" });
        response.end("<Error><Code>SlowDown</Code><Message>busy</Message></Error>");
        return true;
      }
      second = Date.now();
      return false;
    };
    await client.put("a", Buffer.from("x"), 0o644);
    if (first === undefined || second === undefined) throw new Error("expected two PUT attempts");
    expect(second - first).toBeGreaterThanOrEqual(900);
  });

  it("returns OUTCOME_UNKNOWN when a failed write cannot be told apart from another change", async () => {
    let failed = false;
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "PUT" || failed) return false;
      failed = true;
      s3.put("a", "other");
      response.writeHead(503, { "content-type": "application/xml" });
      response.end("<Error><Code>InternalError</Code><Message>server error</Message></Error>");
      return true;
    };
    const error = await failure(client.put("a", Buffer.from("x"), 0o644));
    expect(error.code).toBe("OUTCOME_UNKNOWN");
    expect(error.message).toContain("InternalError");
    expect(error.message).toContain("may or may not have been applied");
    expect(error.context).toMatchObject({
      retryable: true,
      status: 503,
      s3Code: "InternalError",
      s3Message: "server error",
    });
    expect(s3.requestsFor("PUT")).toHaveLength(1);
  });

  it("keeps the 5xx body and Retry-After, returns WRITE_NOT_APPLIED and logs it", async () => {
    const events: { name: string; fields: Record<string, unknown> }[] = [];
    const logged = new ObjectClient({
      baseUrl: s3.baseUrl,
      diskId: s3.diskId,
      apiKey: "key-test",
      operationBudgetMs: 5000,
      logger: {
        event: (name, fields) => {
          events.push({ name, fields: fields === undefined ? {} : { ...fields } });
        },
        notice: () => {},
        close: () => {},
      },
    });
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "PUT") return false;
      response.writeHead(503, { "content-type": "application/xml", "retry-after": "7" });
      response.end("<Error><Code>SlowDown</Code><Message>busy</Message></Error>");
      return true;
    };
    const error = await failure(logged.put("a", Buffer.from("x"), 0o644));
    expect(error.code).toBe("WRITE_NOT_APPLIED");
    expect(error.message).toContain("HTTP 503 SlowDown: busy (Retry-After: 7)");
    expect(error.message).toContain("not applied");
    expect(error.recovery).toBe("Retry the call.");
    expect(error.context).toMatchObject({
      retryable: true,
      status: 503,
      s3Code: "SlowDown",
      s3Message: "busy",
      retryAfter: "7",
    });
    expect(s3.requestsFor("PUT")).toHaveLength(1);
    expect(events).toContainEqual({
      name: "object.mutation_failed",
      fields: { operation: "PutObject", status: 503, code: "SlowDown", retryAfter: "7" },
    });
  });

  it("does not verify or resend a streaming put after an ambiguous failure", async () => {
    let puts = 0;
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "PUT") return false;
      puts++;
      response.writeHead(503, { "content-type": "application/xml" });
      response.end("<Error><Code>SlowDown</Code><Message>busy</Message></Error>");
      return true;
    };
    const stream = (): ReadableStream<Uint8Array> =>
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(Buffer.from("x")));
          controller.close();
        },
      });
    const error = await failure(
      client.putObject(
        "a",
        { length: 1, stream },
        {
          mode: 0o644,
          signal: AbortSignal.timeout(5000),
          budget: client.budget(),
        },
      ),
    );
    expect(error.code).toBe("OUTCOME_UNKNOWN");
    expect(error.context).toMatchObject({ retryable: true, status: 503, s3Code: "SlowDown" });
    expect(puts).toBe(1);
    expect(s3.requestsFor("GET")).toHaveLength(0);
  });

  it("settles a budget-aborted put by verifying within the remaining budget", async () => {
    let started: number | undefined;
    s3.intercept = (_request, _response, recorded) => {
      if (recorded.method !== "PUT" || started !== undefined) return false;
      started = Date.now();
      setTimeout(() => s3.put("a", "x"), 100);
      return true; // never respond, so the PUT aborts when its budget elapses
    };
    const bounded = new ObjectClient({
      baseUrl: s3.baseUrl,
      diskId: s3.diskId,
      apiKey: "key-test",
      operationBudgetMs: 1200,
    });
    expect(await bounded.put("a", Buffer.from("x"), 0o644)).toEqual({ etag: "etag-1" });
    expect(s3.requestsFor("PUT")).toHaveLength(1);
    expect(s3.requestsFor("GET")).toHaveLength(1);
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

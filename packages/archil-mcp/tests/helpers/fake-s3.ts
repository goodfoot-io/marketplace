/**
 * In-process stand-in for Archil's S3-compatible object API, reproducing the
 * behaviour observed against the live service: directory markers as `dir/`
 * keys, implicit parent directories on PUT, 501 for special files, 400 for
 * the reserved `.archil` namespace, 409 when a PUT targets a directory or a
 * file blocks its path, `If-None-Match: *` and `If-Match` preconditions (and
 * 501 for `If-Match` on PUT), the same size-derived ETag from PUT, GET and HEAD,
 * open-ended, suffix (`bytes=-N`) and bounded (`bytes=a-b`) ranged reads,
 * optionally the live service's 200-with-whole-body answer to a range that
 * starts past the end, multipart uploads, DeleteObjects with its habit of
 * answering success for keys it leaves alone, and ListObjectsV2 with prefix, delimiter,
 * max-keys and continuation tokens.
 *
 * @summary In-process fake of Archil's S3-compatible object API for tests
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface StoredObject {
  body: Buffer;
  mode: string | null;
  /** Explicit unquoted ETag; when absent the ETag is derived from the body length. */
  etag?: string;
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage["headers"];
}

/** Return true when the request was fully handled. */
export type Intercept = (request: IncomingMessage, response: ServerResponse, recorded: RecordedRequest) => boolean;

export class FakeS3 {
  readonly objects = new Map<string, StoredObject>();
  readonly special = new Set<string>();
  /** Files no listing shows, such as ones whose name is not UTF-8; they keep their directory from being deleted. */
  readonly hidden = new Set<string>();
  /** Key prefixes another client holds a checkout over; DeleteObjects refuses keys beneath them. */
  readonly held = new Set<string>();
  readonly requests: RecordedRequest[] = [];
  /** Unfinished multipart uploads by upload ID. */
  readonly uploads = new Map<string, { key: string; mode: string | null; parts: Map<number, Buffer> }>();
  private nextUpload = 1;
  intercept: Intercept | undefined;
  /**
   * Answer a suffix or bounded range that starts at or past the end with 200
   * and the whole body, as the live service does, instead of 416.
   */
  pastEndWholeBody = false;
  /** Milliseconds to wait before answering a request; none when unset or zero. */
  latency: ((recorded: RecordedRequest) => number) | undefined;
  private server: Server | undefined;
  private port = 0;

  constructor(readonly diskId = "dsk-test") {}

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> {
    this.server = createServer((request, response) => void this.handle(request, response));
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /**
   * Store a file, creating parent directory markers as the service does.
   *
   * @param key - Object key without a leading slash; each parent segment gets a `dir/` marker
   * @param body - File content; strings are stored as UTF-8
   * @param mode - Octal mode string recorded as metadata, or null for none
   * @param etag - Explicit unquoted ETag, for modelling MD5 ETags and stale ETags left by mount writes
   */
  put(key: string, body: string | Buffer, mode: string | null = null, etag?: string): void {
    const segments = key.split("/");
    for (let index = 1; index < segments.length; index++)
      this.objects.set(`${segments.slice(0, index).join("/")}/`, { body: Buffer.alloc(0), mode: null });
    const stored: StoredObject = { body: Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8"), mode };
    if (etag !== undefined) stored.etag = etag;
    this.objects.set(key, stored);
  }

  private etagOf(object: StoredObject): string {
    return object.etag ?? `etag-${object.body.byteLength}`;
  }

  /**
   * A file or directory (marker or implied by children) at `key`.
   *
   * @param key - Object key, with or without a trailing slash
   * @returns True when a file, directory marker or descendant exists
   */
  exists(key: string): boolean {
    const bare = key.replace(/\/$/u, "");
    return (
      this.objects.has(bare) ||
      this.objects.has(`${bare}/`) ||
      [...this.objects.keys()].some((existing) => existing.startsWith(`${bare}/`))
    );
  }

  mkdir(key: string): void {
    this.put(`${key.replace(/\/$/u, "")}/`, "");
  }

  requestsFor(method: string, path?: string): RecordedRequest[] {
    return this.requests.filter((entry) => entry.method === method && (path === undefined || entry.path === path));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const recorded: RecordedRequest = {
      method: request.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      headers: request.headers,
    };
    this.requests.push(recorded);
    const delay = this.latency?.(recorded) ?? 0;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    if (this.intercept?.(request, response, recorded) === true) return;
    const body = await readBody(request);
    if (request.headers.authorization !== "Bearer key-test")
      return error(response, 403, "AccessDenied", "Access denied");
    const prefix = `/${this.diskId}`;
    if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`))
      return error(response, 404, "NoSuchBucket", "No such bucket");
    const key = url.pathname
      .slice(prefix.length + 1)
      .split("/")
      .map(decodeURIComponent)
      .join("/");
    const method = request.method ?? "GET";
    if (key === "" && method === "GET") return this.list(url.searchParams, response);
    if (key === "" && method === "POST" && url.searchParams.has("delete"))
      return this.deleteMany(body.toString("utf8"), response);
    if (this.special.has(key))
      return error(
        response,
        501,
        "NotImplemented",
        "The S3 API can only read regular files and directory markers. Use a filesystem client to access this object.",
      );
    const uploadId = url.searchParams.get("uploadId");
    if (method === "POST" && url.searchParams.has("uploads")) {
      const id = `upload-${this.nextUpload++}`;
      const mode = request.headers["x-archil-mode"];
      this.uploads.set(id, { key, mode: typeof mode === "string" ? mode : null, parts: new Map() });
      response.writeHead(200, { "content-type": "application/xml" });
      response.end(
        `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Key>${escapeXml(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
      );
      return;
    }
    if (uploadId !== null) {
      const upload = this.uploads.get(uploadId);
      if (upload === undefined) return error(response, 404, "NoSuchUpload", "The upload does not exist", method);
      if (method === "PUT") {
        const partNumber = Number(url.searchParams.get("partNumber"));
        upload.parts.set(partNumber, body);
        response.writeHead(200, { etag: `"part-${partNumber}-${body.byteLength}"`, "content-length": "0" });
        response.end();
        return;
      }
      if (method === "DELETE") {
        this.uploads.delete(uploadId);
        response.writeHead(204);
        response.end();
        return;
      }
      if (method === "POST") {
        if (request.headers["if-none-match"] === "*" && this.exists(key))
          return error(
            response,
            412,
            "PreconditionFailed",
            "At least one of the preconditions you specified did not hold.",
          );
        const numbers = [...body.toString("utf8").matchAll(/<PartNumber>(\d+)<\/PartNumber>/gu)].map((match) =>
          Number(match[1]),
        );
        const assembled = Buffer.concat(numbers.map((number) => upload.parts.get(number) ?? Buffer.alloc(0)));
        this.uploads.delete(uploadId);
        this.put(key, assembled, upload.mode);
        response.writeHead(200, { "content-type": "application/xml" });
        response.end(
          `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Key>${escapeXml(key)}</Key><ETag>&quot;etag-${assembled.byteLength}-${numbers.length}&quot;</ETag></CompleteMultipartUploadResult>`,
        );
        return;
      }
    }
    if (method === "GET" || method === "HEAD") {
      const object = this.objects.get(key);
      if (object === undefined) return error(response, 404, "NoSuchKey", "The specified key does not exist", method);
      const ifMatch = request.headers["if-match"];
      if (typeof ifMatch === "string" && ifMatch !== `"${this.etagOf(object)}"`)
        return error(
          response,
          412,
          "PreconditionFailed",
          "At least one of the preconditions you specified did not hold.",
          method,
        );
      const size = object.body.byteLength;
      const suffix = /^bytes=-(\d+)$/u.exec(request.headers.range ?? "");
      const bounded = /^bytes=(\d+)-(\d+)$/u.exec(request.headers.range ?? "");
      if (suffix !== null || bounded !== null) {
        const start = suffix !== null ? Math.max(0, size - Number(suffix[1])) : Number(bounded?.[1]);
        const last = suffix !== null ? size - 1 : Math.min(Number(bounded?.[2]), size - 1);
        const satisfiable = suffix !== null ? Number(suffix[1]) > 0 && size > 0 : start < size;
        if (!satisfiable && !(this.pastEndWholeBody && suffix === null)) {
          response.writeHead(416, { "content-range": `bytes */${size}`, "content-length": "0" });
          response.end();
          return;
        }
        const whole = !satisfiable;
        const slice = whole ? object.body : object.body.subarray(start, last + 1);
        response.writeHead(whole ? 200 : 206, {
          "content-length": String(slice.byteLength),
          ...(whole ? {} : { "content-range": `bytes ${start}-${last}/${size}` }),
          "content-type": "application/octet-stream",
          etag: `"${this.etagOf(object)}"`,
          "last-modified": "Wed, 09 Dec 2026 01:21:33 GMT",
        });
        response.end(method === "HEAD" ? undefined : slice);
        return;
      }
      const range = /^bytes=(\d+)-$/u.exec(request.headers.range ?? "");
      if (range !== null) {
        const start = Number(range[1]);
        const slice = object.body.subarray(start);
        response.writeHead(206, {
          "content-length": String(slice.byteLength),
          "content-range": `bytes ${start}-${object.body.byteLength - 1}/${object.body.byteLength}`,
          "content-type": "application/octet-stream",
          etag: `"${this.etagOf(object)}"`,
        });
        response.end(method === "HEAD" ? undefined : slice);
        return;
      }
      response.writeHead(200, {
        "content-length": String(object.body.byteLength),
        "content-type": "application/octet-stream",
        etag: `"${this.etagOf(object)}"`,
        "last-modified": "Wed, 09 Dec 2026 01:21:33 GMT",
      });
      response.end(method === "HEAD" ? undefined : object.body);
      return;
    }
    if (method === "PUT") {
      // The live service honours If-Match on reads only.
      if (request.headers["if-match"] !== undefined)
        return error(
          response,
          501,
          "NotImplemented",
          "The If-Match precondition is not implemented for this operation.",
        );
      if (key.split("/")[0] === ".archil")
        return error(
          response,
          400,
          "InvalidRequest",
          'The path component ".archil" is reserved for server-internal use and cannot be written via S3.',
        );
      if (request.headers["if-none-match"] === "*" && this.exists(key))
        return error(
          response,
          412,
          "PreconditionFailed",
          "At least one of the preconditions you specified did not hold.",
        );
      if (!key.endsWith("/") && [...this.objects.keys()].some((existing) => existing.startsWith(`${key}/`)))
        return error(response, 409, "OperationAborted", "The destination key names an existing directory.");
      const segments = key.replace(/\/$/u, "").split("/");
      for (let index = 1; index < segments.length; index++) {
        const ancestor = segments.slice(0, index).join("/");
        if (this.objects.has(ancestor))
          return error(
            response,
            409,
            "OperationAborted",
            `Cannot create the object: an existing object at /${ancestor} blocks the path. Delete or rename it first.`,
          );
      }
      const mode = request.headers["x-archil-mode"];
      this.put(key, body, typeof mode === "string" ? mode : null);
      response.writeHead(200, { etag: `"etag-${body.byteLength}"`, "content-length": "0" });
      response.end();
      return;
    }
    if (method === "DELETE") {
      this.objects.delete(key);
      response.writeHead(204);
      response.end();
      return;
    }
    error(response, 405, "MethodNotAllowed", "Method not allowed");
  }

  /**
   * DeleteObjects as the live service answers it: per-key errors only for
   * reserved and held keys. A missing key, a directory that still has
   * contents and a path through a link are accepted and left alone.
   *
   * @param xml - Request body
   * @param response - Response to answer on
   */
  private deleteMany(xml: string, response: ServerResponse): void {
    const keys = [...xml.matchAll(/<Key>([\s\S]*?)<\/Key>/gu)].map((match) =>
      (match[1] ?? "").replace(/&#(\d+);/gu, (_whole, code: string) => String.fromCodePoint(Number(code))),
    );
    if (keys.length === 0 || keys.length > 1000) {
      error(response, 400, "MalformedXML", "DeleteObjects supports at most 1000 objects per request.");
      return;
    }
    const errors: string[] = [];
    for (const key of keys) {
      const refuse = (code: string, message: string): number =>
        errors.push(`<Error><Key>${escapeXml(key)}</Key><Code>${code}</Code><Message>${message}</Message></Error>`);
      if (key.split("/")[0] === ".archil") refuse("InvalidRequest", "The path component is reserved.");
      else if ([...this.held].some((prefix) => key.startsWith(prefix)))
        refuse("OperationAborted", "The path cannot be deleted because another client holds a write delegation.");
      else if (!key.endsWith("/")) {
        this.objects.delete(key);
        this.special.delete(key);
      } else if (
        ![...this.objects.keys(), ...this.special, ...this.hidden].some(
          (existing) => existing !== key && existing.startsWith(key),
        )
      )
        this.objects.delete(key);
    }
    response.writeHead(200, { "content-type": "application/xml" });
    response.end(`<?xml version="1.0" encoding="UTF-8"?><DeleteResult>${errors.join("")}</DeleteResult>`);
  }

  private list(query: URLSearchParams, response: ServerResponse): void {
    const prefix = query.get("prefix") ?? "";
    const delimiter = query.get("delimiter");
    const maxKeys = Number(query.get("max-keys") ?? "1000");
    const after = query.get("continuation-token");
    const startAfter = after === null ? null : Buffer.from(after, "base64url").toString("utf8");
    const entries: { kind: "object" | "prefix"; key: string }[] = [];
    const seen = new Set<string>();
    for (const key of [...this.objects.keys(), ...this.special].sort()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const slash = delimiter === "/" ? rest.indexOf("/") : -1;
      if (slash !== -1) {
        const common = `${prefix}${rest.slice(0, slash + 1)}`;
        if (!seen.has(common)) {
          seen.add(common);
          entries.push({ kind: "prefix", key: common });
        }
        continue;
      }
      entries.push({ kind: "object", key });
    }
    const remaining = entries.filter((entry) => startAfter === null || entry.key > startAfter);
    const page = remaining.slice(0, maxKeys);
    const truncated = remaining.length > page.length;
    const last = page.at(-1);
    const contents = page
      .filter((entry) => entry.kind === "object")
      .map((entry) => {
        const object = this.objects.get(entry.key);
        const size = object?.body.byteLength ?? 0;
        const etag = object === undefined ? `etag-${size}` : this.etagOf(object);
        return `<Contents><Key>${escapeXml(entry.key)}</Key><LastModified>2026-12-09T01:21:33.000Z</LastModified><ETag>&quot;${escapeXml(etag)}&quot;</ETag><Size>${size}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
      })
      .join("");
    const prefixes = page
      .filter((entry) => entry.kind === "prefix")
      .map((entry) => `<CommonPrefixes><Prefix>${escapeXml(entry.key)}</Prefix></CommonPrefixes>`)
      .join("");
    const next =
      truncated && last !== undefined
        ? `<NextContinuationToken>${Buffer.from(last.key, "utf8").toString("base64url")}</NextContinuationToken>`
        : "";
    const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${this.diskId}</Name>${
      prefix === "" ? "<Prefix/>" : `<Prefix>${escapeXml(prefix)}</Prefix>`
    }<MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${contents}${prefixes}<KeyCount>${page.length}</KeyCount>${next}</ListBucketResult>`;
    response.writeHead(200, { "content-type": "application/xml" });
    response.end(xml);
  }
}

/**
 * Escapes the five XML special characters for embedding text in a response body.
 *
 * @param value - Raw text such as an object key
 * @returns The text with `&`, `<`, `>`, `"` and `'` replaced by entities
 */
export function escapeXml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
}

function error(response: ServerResponse, status: number, code: string, message: string, method = "GET"): void {
  const xml = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${escapeXml(message)}</Message><RequestId>req-1</RequestId></Error>`;
  response.writeHead(status, { "content-type": "application/xml", "content-length": String(Buffer.byteLength(xml)) });
  response.end(method === "HEAD" ? undefined : xml);
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

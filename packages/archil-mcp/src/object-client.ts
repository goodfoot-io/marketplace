/**
 * Native object access to the configured disk through Archil's S3-compatible
 * API.
 *
 * The SDK's object helpers buffer whole responses, so reads here stream the
 * body and abort as soon as it exceeds the caller's bound. Requests carry the
 * API key as a bearer credential to the configured object endpoint only:
 * redirects are never followed. Reads retry transient failures; a mutation
 * whose outcome the network hides is reported as unknown, never replayed.
 *
 * Every tool call runs within one `OperationBudget` (30 seconds by default)
 * that covers all of its requests, retries, metadata checks and pagination.
 * A read that exhausts the budget fails with FILE_OPERATION_TIMEOUT.
 *
 * @summary Bounded, retrying S3-compatible object client for the disk with a shared per-operation time budget
 */

import { DomainError, sanitize } from "./errors.js";

export interface ObjectClientOptions {
  baseUrl: string;
  diskId: string;
  apiKey: string;
  /**
   * Owner for every file and directory this client creates, sent as
   * `x-archil-uid` and `x-archil-gid` on PutObject and CreateMultipartUpload.
   * Archil gives the parent directories a write creates the same owner.
   * Undefined sends neither header, so Archil's default, root, applies.
   */
  owner?: { uid: number; gid: number };
  /** Total budget for one file-tool operation, in milliseconds. Defaults to 30 seconds. */
  operationBudgetMs?: number;
  fetch?: typeof fetch;
}

/** Longest one attempt of a metadata request may take before it is abandoned and retried. */
const ATTEMPT_MS = 10_000;

/** One deadline shared by every native request a single file-tool call makes. */
export class OperationBudget {
  private readonly deadline: number;

  constructor(
    readonly totalMs: number,
    private readonly now: () => number = Date.now,
  ) {
    this.deadline = now() + totalMs;
  }

  remainingMs(): number {
    return Math.max(0, this.deadline - this.now());
  }

  get exhausted(): boolean {
    return this.remainingMs() === 0;
  }

  /**
   * Create a signal tied to the remaining budget. Always at least 1 ms so an
   * exhausted budget still yields a signal that aborts promptly.
   *
   * @returns Signal that aborts with a TimeoutError when the remaining budget elapses
   */
  signal(): AbortSignal {
    return AbortSignal.timeout(Math.max(1, this.remainingMs()));
  }

  /**
   * Create a signal for one attempt of a small metadata request (HEAD or
   * list). It is cut short of the whole budget so that a stalled connection
   * leaves time for the retries; a body download keeps the full `signal`.
   *
   * @returns Signal that aborts after `ATTEMPT_MS` or the remaining budget, whichever is sooner
   */
  attemptSignal(): AbortSignal {
    return AbortSignal.timeout(Math.max(1, Math.min(ATTEMPT_MS, this.remainingMs())));
  }

  timeout(operation: string, subject: string): DomainError {
    return new DomainError(
      "FILE_OPERATION_TIMEOUT",
      `${operation} for ${subject} did not finish within the ${Math.round(this.totalMs / 1000)}-second file operation budget.`,
    );
  }
}

export interface ObjectMetadata {
  sizeBytes: number;
  etag: string | null;
  contentType: string | null;
  lastModified: string | null;
}

export interface ListedObject {
  key: string;
  sizeBytes: number;
  etag: string | null;
  lastModified: string | null;
}

export interface ListPage {
  objects: ListedObject[];
  commonPrefixes: string[];
  isTruncated: boolean;
  nextContinuationToken: string | null;
}

export type BoundedRead =
  | { kind: "ok"; bytes: Uint8Array; metadata: ObjectMetadata }
  | { kind: "tooLarge"; sizeBytes: number | null }
  | { kind: "notFound" };

/** Receives one read attempt's body in order. */
export interface StreamSink<T> {
  /** Accept the next bytes; return false to stop reading. */
  write(chunk: Uint8Array): boolean;
  /** Produce the result; `complete` is false when the sink stopped the read early. */
  finish(complete: boolean): T;
}

/** A request body streamed from elsewhere: exactly `length` bytes. */
export interface StreamBody {
  length: number;
  stream: () => ReadableStream<Uint8Array>;
}

type RequestBody = Uint8Array | StreamBody;

export type OpenRead =
  | {
      kind: "ok";
      /** First byte the body carries; 0 when the service ignored the range. */
      offset: number;
      /** The whole object's size, when the service declared it. */
      totalBytes: number | null;
      etag: string | null;
      body: ReadableStream<Uint8Array>;
    }
  | { kind: "notFound" }
  | { kind: "changed" };

const READ_ATTEMPTS = 3;
const DEFAULT_BUDGET_MS = 30_000;

export class ObjectClient {
  private readonly fetchImpl: typeof fetch;
  private readonly budgetMs: number;

  constructor(private readonly options: ObjectClientOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.budgetMs = options.operationBudgetMs ?? DEFAULT_BUDGET_MS;
  }

  /**
   * Start the budget for one file-tool operation; pass it to every request the operation makes.
   *
   * @returns Fresh budget whose deadline is the configured operation budget from now
   */
  budget(): OperationBudget {
    return new OperationBudget(this.budgetMs);
  }

  /**
   * Read a whole object, aborting without partial content once it exceeds `maxBytes`.
   *
   * @param key - Object key relative to the disk root, without a leading slash
   * @param maxBytes - Largest body size accepted, checked against the declared length and the streamed total
   * @param budget - Shared deadline covering every attempt and backoff of this read
   * @returns The bytes and metadata, `tooLarge` (with the declared size when known), or `notFound`
   */
  async getBounded(key: string, maxBytes: number, budget = this.budget()): Promise<BoundedRead> {
    return this.withReadRetries("GetObject", key, budget, async () => {
      const response = await this.request("GET", key, budget.signal());
      if (response.status === 404) {
        await discard(response);
        return { kind: "notFound" } as const;
      }
      if (!response.ok) throw await this.failure("GetObject", key, response);
      const declared = parseLength(response.headers.get("content-length"));
      if (declared !== null && declared > maxBytes) {
        await discard(response);
        return { kind: "tooLarge", sizeBytes: declared } as const;
      }
      const body = response.body;
      const chunks: Uint8Array[] = [];
      let total = 0;
      if (body !== null) {
        const reader = body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return { kind: "tooLarge", sizeBytes: null } as const;
          }
          chunks.push(value);
        }
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { kind: "ok", bytes, metadata: metadataFrom(response.headers, total) } as const;
    });
  }

  /**
   * Stream an object's body into a sink that may end the read early. A
   * transient failure is retried from the start with a fresh sink, so a sink
   * never sees the same bytes twice.
   *
   * @param key - Object key relative to the disk root, without a leading slash
   * @param budget - Shared deadline covering every attempt and backoff of this read
   * @param open - Creates the sink for one attempt, given the object's declared size when known
   * @returns The sink's value, the object's metadata, its size (null when undeclared and not read to the end) and whether the whole body was read, or `notFound`
   */
  async readStream<T>(
    key: string,
    budget: OperationBudget,
    open: (declaredBytes: number | null) => StreamSink<T>,
  ): Promise<
    | { kind: "ok"; value: T; metadata: ObjectMetadata; sizeBytes: number | null; complete: boolean }
    | { kind: "notFound" }
  > {
    return this.withReadRetries("GetObject", key, budget, async () => {
      const response = await this.request("GET", key, budget.signal());
      if (response.status === 404) {
        await discard(response);
        return { kind: "notFound" } as const;
      }
      if (!response.ok) throw await this.failure("GetObject", key, response);
      const declared = parseLength(response.headers.get("content-length"));
      const sink = open(declared);
      let received = 0;
      let complete = true;
      const reader = response.body?.getReader();
      if (reader !== undefined) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          received += value.byteLength;
          if (!sink.write(value)) {
            complete = false;
            await reader.cancel().catch(() => undefined);
            break;
          }
        }
      }
      return {
        kind: "ok",
        value: sink.finish(complete),
        metadata: metadataFrom(response.headers, declared ?? received),
        sizeBytes: declared ?? (complete ? received : null),
        complete,
      } as const;
    });
  }

  /**
   * Fetch metadata for `key` with a HEAD request, retrying transient failures.
   *
   * @param key - Object key relative to the disk root, without a leading slash
   * @param budget - Shared deadline covering every attempt and backoff
   * @returns Size, ETag, content type and modification time, or null when the object is absent
   */
  async head(key: string, budget = this.budget()): Promise<ObjectMetadata | null> {
    return this.withReadRetries("HeadObject", key, budget, async () => {
      const response = await this.request("HEAD", key, budget.attemptSignal());
      if (response.status === 404) return null;
      if (!response.ok) throw await this.failure("HeadObject", key, response);
      return metadataFrom(response.headers, parseLength(response.headers.get("content-length")) ?? 0);
    });
  }

  /**
   * Replace `key` with `bytes`. Not retried: an ambiguous outcome is reported as unknown.
   *
   * @param key - Object key relative to the disk root, without a leading slash
   * @param bytes - Complete new file content
   * @param mode - POSIX permission bits for the file, sent in octal
   * @param budget - Shared deadline; the write is not sent when it is already exhausted
   * @returns The ETag of the written object, or null when the service sent none
   */
  async put(key: string, bytes: Uint8Array, mode: number, budget = this.budget()): Promise<{ etag: string | null }> {
    if (budget.exhausted)
      throw new DomainError(
        "FILE_OPERATION_TIMEOUT",
        `The file operation budget ran out before ${displayKey(key)} was sent; nothing was written.`,
      );
    const written = await this.putObject(key, bytes, { mode, signal: budget.signal() });
    if (written.kind === "exists") throw new DomainError("WRITE_CONFLICT", `${displayKey(key)} already exists.`);
    return { etag: written.etag };
  }

  /**
   * One PutObject request. `body` is either the bytes or a stream of exactly
   * `length` bytes. With `ifNoneMatch`, an existing file or directory at `key`
   * is left alone and reported as `exists`. Never retried here: a transport
   * failure or 5xx is OUTCOME_UNKNOWN, marked retryable for callers that can
   * safely send the same bytes again.
   *
   * @param key - Object key relative to the disk root, without a leading slash
   * @param body - Bytes to store, or a stream of exactly `length` bytes
   * @param options - Request settings
   * @param options.mode - POSIX permission bits for the file, sent in octal
   * @param options.signal - Aborts the request, typically derived from the operation budget
   * @param options.ifNoneMatch - When true, the write is refused if anything already exists at `key`
   * @returns `written` with the new ETag, or `exists` when `ifNoneMatch` found an existing entry
   */
  async putObject(
    key: string,
    body: Uint8Array | StreamBody,
    options: { mode: number; signal: AbortSignal; ifNoneMatch?: boolean },
  ): Promise<{ kind: "written"; etag: string | null } | { kind: "exists" }> {
    const headers: Record<string, string> = {
      "content-type": "application/octet-stream",
      ...this.ownership(options.mode),
    };
    if (options.ifNoneMatch === true) headers["if-none-match"] = "*";
    if (!(body instanceof Uint8Array)) headers["content-length"] = String(body.length);
    const response = await this.mutation("PutObject", key, () =>
      this.request("PUT", key, options.signal, { body, headers }),
    );
    if (response.status === 412 && options.ifNoneMatch === true) {
      await discard(response);
      return { kind: "exists" };
    }
    if (!response.ok) throw await this.mutationFailure("PutObject", key, response);
    await discard(response);
    return { kind: "written", etag: unquote(response.headers.get("etag")) };
  }

  /**
   * The headers that set a created file's permission bits and, when configured, its owner.
   *
   * @param mode - POSIX permission bits, sent in octal
   * @returns `x-archil-mode`, plus `x-archil-uid` and `x-archil-gid` when an owner is configured
   */
  private ownership(mode: number): Record<string, string> {
    const owner = this.options.owner;
    return {
      "x-archil-mode": mode.toString(8),
      ...(owner === undefined ? {} : { "x-archil-uid": String(owner.uid), "x-archil-gid": String(owner.gid) }),
    };
  }

  /**
   * Start a multipart upload whose parts will form `key` with permission bits `mode`.
   *
   * @param key - Object key relative to the disk root, without a leading slash
   * @param mode - POSIX permission bits for the finished file, sent in octal
   * @param signal - Aborts the request
   * @returns Upload ID to pass to every later part, completion or abort
   */
  async createMultipartUpload(key: string, mode: number, signal: AbortSignal): Promise<string> {
    const response = await this.transient("CreateMultipartUpload", key, () =>
      this.request("POST", key, signal, { query: "uploads", headers: this.ownership(mode) }),
    );
    if (!response.ok) throw await this.failure("CreateMultipartUpload", key, response);
    const uploadId = xmlValue(await response.text(), "UploadId");
    if (uploadId === undefined || uploadId === "")
      throw new DomainError("PROVIDER_REJECTED", `The object service started no upload for ${displayKey(key)}.`);
    return uploadId;
  }

  /**
   * Upload one part; returns its ETag exactly as the service sent it. Safe to repeat.
   *
   * @param key - Object key of the upload's destination
   * @param uploadId - Upload ID from {@link ObjectClient.createMultipartUpload}
   * @param partNumber - One-based position of this part in the final object
   * @param bytes - Content of this part
   * @param signal - Aborts the request
   * @returns The part's ETag, unmodified, for use in the completion request
   */
  async uploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<string> {
    const query = new URLSearchParams({ partNumber: String(partNumber), uploadId }).toString();
    const response = await this.transient("UploadPart", key, () =>
      this.request("PUT", key, signal, { query, body: bytes }),
    );
    if (!response.ok) throw await this.failure("UploadPart", key, response);
    await discard(response);
    const etag = response.headers.get("etag");
    if (etag === null)
      throw new DomainError(
        "PROVIDER_REJECTED",
        `The object service returned no ETag for a part of ${displayKey(key)}.`,
      );
    return etag;
  }

  /**
   * Assemble the uploaded parts into `key`. A transport failure or 5xx is
   * OUTCOME_UNKNOWN (retryable); a repeat after an applied completion reports
   * `noSuchUpload`, which the caller resolves by inspecting the object.
   *
   * @param key - Object key of the upload's destination
   * @param uploadId - Upload ID from {@link ObjectClient.createMultipartUpload}
   * @param parts - Uploaded parts in ascending part-number order with their ETags
   * @param options - Request settings
   * @param options.signal - Aborts the request
   * @param options.ifNoneMatch - When true, completion is refused if anything already exists at `key`
   * @returns `written` with the final ETag, `exists` when `ifNoneMatch` refused, or `noSuchUpload` when the upload ID is unknown
   */
  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: readonly { partNumber: number; etag: string }[],
    options: { signal: AbortSignal; ifNoneMatch?: boolean },
  ): Promise<{ kind: "written"; etag: string | null } | { kind: "exists" } | { kind: "noSuchUpload" }> {
    const xml = `<CompleteMultipartUpload>${parts
      .map((part) => `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${escapeXml(part.etag)}</ETag></Part>`)
      .join("")}</CompleteMultipartUpload>`;
    const headers: Record<string, string> = { "content-type": "application/xml" };
    if (options.ifNoneMatch === true) headers["if-none-match"] = "*";
    const query = new URLSearchParams({ uploadId }).toString();
    const response = await this.mutation("CompleteMultipartUpload", key, () =>
      this.request("POST", key, options.signal, { query, body: new TextEncoder().encode(xml), headers }),
    );
    if (response.status === 412 && options.ifNoneMatch === true) {
      await discard(response);
      return { kind: "exists" };
    }
    if (response.status === 404) {
      const text = await response.text().catch(() => "");
      if (xmlValue(text, "Code") === "NoSuchUpload") return { kind: "noSuchUpload" };
      throw new DomainError(
        "PROVIDER_REJECTED",
        `The object service could not complete ${displayKey(key)} (HTTP 404).`,
      );
    }
    if (!response.ok) throw await this.mutationFailure("CompleteMultipartUpload", key, response);
    // S3 may report a failed completion inside a 200 response.
    const text = await response.text().catch(() => "");
    if (/<Error>/u.test(text))
      throw new DomainError(
        "OUTCOME_UNKNOWN",
        `The object service reported ${sanitize(xmlValue(text, "Code") ?? "an error")} while completing ${displayKey(key)}.`,
        { context: { retryable: true } },
      );
    return { kind: "written", etag: unquote(xmlValue(text, "ETag") ?? response.headers.get("etag")) };
  }

  /**
   * Discard an unfinished multipart upload and its parts. An upload that is already gone is not an error.
   *
   * @param key - Object key of the upload's destination
   * @param uploadId - Upload ID to abort
   * @param signal - Aborts the request
   */
  async abortMultipartUpload(key: string, uploadId: string, signal: AbortSignal): Promise<void> {
    const query = new URLSearchParams({ uploadId }).toString();
    const response = await this.request("DELETE", key, signal, { query });
    await discard(response);
    if (!response.ok && response.status !== 404) throw await this.failure("AbortMultipartUpload", key, response);
  }

  /**
   * Open `key` for streaming, optionally from byte `offset` and only while its
   * ETag still equals `ifMatch`. `changed` means the object no longer matches.
   * A symlink or special file fails with UNSUPPORTED_FILE_TYPE.
   *
   * @param key - Object key relative to the disk root, without a leading slash
   * @param options - Request settings
   * @param options.signal - Aborts the request and the returned body stream
   * @param options.offset - First byte to read; 0 or omitted reads from the start
   * @param options.ifMatch - ETag the object must still have; null or omitted disables the check
   * @returns The body with its starting offset, total size and ETag, `notFound`, or `changed` when the ETag no longer matches
   */
  async openRead(
    key: string,
    options: { signal: AbortSignal; offset?: number; ifMatch?: string | null },
  ): Promise<OpenRead> {
    const headers: Record<string, string> = {};
    const offset = options.offset ?? 0;
    if (offset > 0) headers.range = `bytes=${offset}-`;
    if (options.ifMatch !== undefined && options.ifMatch !== null) headers["if-match"] = `"${options.ifMatch}"`;
    const response = await this.transient("GetObject", key, () =>
      this.request("GET", key, options.signal, { headers }),
    );
    if (response.status === 404) {
      await discard(response);
      return { kind: "notFound" };
    }
    if (response.status === 412) {
      await discard(response);
      return { kind: "changed" };
    }
    if (response.status === 416) {
      await discard(response);
      return { kind: "ok", offset, totalBytes: offset, etag: options.ifMatch ?? null, body: emptyStream() };
    }
    if (!response.ok) throw await this.failure("GetObject", key, response);
    const partial = response.status === 206;
    const range = partial ? /\/(\d+)$/u.exec(response.headers.get("content-range") ?? "") : null;
    const length = parseLength(response.headers.get("content-length"));
    const totalBytes = partial ? Number(range?.[1] ?? Number.NaN) : (length ?? Number.NaN);
    return {
      kind: "ok",
      offset: partial ? offset : 0,
      totalBytes: Number.isNaN(totalBytes) ? null : totalBytes,
      etag: unquote(response.headers.get("etag")),
      body: response.body ?? emptyStream(),
    };
  }

  /**
   * Run a request that is safe to repeat; transport failures become retryable RESOURCE_UNAVAILABLE.
   *
   * @param operation - S3 operation name used in the error message
   * @param key - Object key, shown to the user in the error message
   * @param send - Issues the request
   * @returns The response of `send`, whatever its status
   */
  private async transient(operation: string, key: string, send: () => Promise<Response>): Promise<Response> {
    try {
      return await send();
    } catch (error) {
      if (error instanceof DomainError || isAbort(error)) throw error;
      throw new DomainError(
        "RESOURCE_UNAVAILABLE",
        `The object service did not complete ${operation} for ${displayKey(key)}: ${transportReason(error)}.`,
        { context: { retryable: true } },
      );
    }
  }

  /**
   * Run a mutation; a transport failure leaves its outcome unknown.
   *
   * @param _operation - S3 operation name, accepted for call-site symmetry with `transient` and not used
   * @param key - Object key, shown to the user in the error message
   * @param send - Issues the request exactly once
   * @returns The response of `send`, whatever its status
   */
  private async mutation(_operation: string, key: string, send: () => Promise<Response>): Promise<Response> {
    try {
      return await send();
    } catch (error) {
      if (error instanceof DomainError || isAbort(error)) throw error;
      throw new DomainError(
        "OUTCOME_UNKNOWN",
        `The write to ${displayKey(key)} may or may not have been applied: ${transportReason(error)}.`,
        {
          recovery: "Inspect the file with stat_file or read_file before deciding whether to write again.",
          context: { retryable: true },
        },
      );
    }
  }

  private async mutationFailure(operation: string, key: string, response: Response): Promise<DomainError> {
    if (response.status >= 500) {
      await discard(response);
      return new DomainError(
        "OUTCOME_UNKNOWN",
        `The object service failed while writing ${displayKey(key)} (HTTP ${response.status}); the write may have been applied.`,
        {
          recovery: "Inspect the file with stat_file or read_file before deciding whether to write again.",
          context: { retryable: true },
        },
      );
    }
    return await this.failure(operation, key, response);
  }

  async delete(key: string, budget = this.budget()): Promise<void> {
    const response = await this.request("DELETE", key, budget.signal());
    await discard(response);
    if (!response.ok && response.status !== 404) throw await this.failure("DeleteObject", key, response);
  }

  /**
   * Fetch one ListObjectsV2 page, retrying transient failures within the budget.
   *
   * @param options - Listing request
   * @param options.prefix - Key prefix to list under; empty lists from the disk root
   * @param options.delimiter - When true, groups keys at `/` into common prefixes instead of recursing
   * @param options.continuationToken - Token from the previous page's `nextContinuationToken`
   * @param options.maxKeys - Upper bound on entries in this page; the service default applies when omitted
   * @param options.budget - Shared deadline; a new budget is started when omitted
   * @returns The page's objects and common prefixes with the token for the next page when truncated
   */
  async list(options: {
    prefix: string;
    delimiter: boolean;
    continuationToken?: string | null;
    maxKeys?: number;
    budget?: OperationBudget;
  }): Promise<ListPage> {
    const budget = options.budget ?? this.budget();
    const query = new URLSearchParams({ "list-type": "2" });
    if (options.prefix !== "") query.set("prefix", options.prefix);
    if (options.delimiter) query.set("delimiter", "/");
    if (options.continuationToken) query.set("continuation-token", options.continuationToken);
    if (options.maxKeys !== undefined) query.set("max-keys", String(options.maxKeys));
    return this.withReadRetries("ListObjectsV2", options.prefix, budget, async () => {
      const response = await this.request("GET", "", budget.attemptSignal(), { query: query.toString() });
      if (!response.ok) throw await this.failure("ListObjectsV2", options.prefix, response);
      return parseListing(await response.text());
    });
  }

  private async request(
    method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE",
    key: string,
    signal: AbortSignal,
    init: { body?: RequestBody; headers?: Record<string, string>; query?: string } = {},
  ): Promise<Response> {
    const encoded = key === "" ? "" : `/${key.split("/").map(encodeURIComponent).join("/")}`;
    const url = `${this.options.baseUrl}/${encodeURIComponent(this.options.diskId)}${encoded}${
      init.query ? `?${init.query}` : ""
    }`;
    const response = await this.fetchImpl(url, {
      method,
      redirect: "manual",
      signal,
      headers: { authorization: `Bearer ${this.options.apiKey}`, ...init.headers },
      ...requestBody(init.body),
    });
    if (response.status >= 300 && response.status < 400) {
      await discard(response);
      throw new DomainError(
        "PROVIDER_REJECTED",
        `The object service answered with a redirect (HTTP ${response.status}); it was not followed.`,
        { recovery: "Check the configured object endpoint (--s3-base-url)." },
      );
    }
    return response;
  }

  private async withReadRetries<T>(
    operation: string,
    key: string,
    budget: OperationBudget,
    run: () => Promise<T>,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
      if (budget.exhausted) throw budget.timeout(operation, displayKey(key));
      try {
        return await run();
      } catch (error) {
        if (error instanceof DomainError && !(error.context.retryable === true)) throw error;
        if (budget.exhausted) throw budget.timeout(operation, displayKey(key));
        lastError = error;
        if (attempt < READ_ATTEMPTS - 1) {
          const backoff = 250 * 2 ** attempt;
          if (budget.remainingMs() <= backoff) throw budget.timeout(operation, displayKey(key));
          await sleep(backoff);
        }
      }
    }
    if (lastError instanceof DomainError) {
      const { retryable: _retryable, ...context } = lastError.context;
      throw new DomainError("RESOURCE_UNAVAILABLE", lastError.message, { context });
    }
    throw new DomainError(
      "RESOURCE_UNAVAILABLE",
      `The object service did not complete ${operation}: ${transportReason(lastError)}.`,
      { recovery: "Retry shortly; check network access to the configured object endpoint." },
    );
  }

  private async failure(operation: string, key: string, response: Response): Promise<DomainError> {
    const text = await response.text().catch(() => "");
    const code = xmlValue(text, "Code") ?? "";
    const message = sanitize(xmlValue(text, "Message") ?? response.statusText ?? "");
    const subject = displayKey(key);
    if (response.status === 401 || response.status === 403)
      return new DomainError(
        "PROVIDER_REJECTED",
        `The Archil object service denied ${operation} for ${subject} (HTTP ${response.status}).`,
        { recovery: "Check the disk ID, region and API key permissions." },
      );
    if (response.status === 501)
      return new DomainError(
        "UNSUPPORTED_FILE_TYPE",
        `${subject} is a symlink or special file that the native object API cannot read.`,
      );
    if (response.status === 409 && code === "OperationAborted" && /blocks the path/iu.test(message))
      return new DomainError(
        "NOT_DIRECTORY",
        `A file or symbolic link already exists where ${subject} needs a parent directory.`,
        {
          recovery: "Choose a path whose parent directories are real directories, or remove what blocks it first.",
        },
      );
    if (response.status === 409 && code === "OperationAborted")
      return new DomainError("IS_DIRECTORY", `${subject} names an existing directory.`);
    if (response.status === 409)
      return new DomainError(
        "DELEGATION_CONFLICT",
        `${subject} is held by a conflicting mounted-client delegation (${code || "conflict"}): ${message} No forced checkout was attempted.`,
      );
    if (response.status === 400 && /reserved/iu.test(message))
      return new DomainError("RESERVED_PATH", `${subject} is in the reserved .archil namespace.`);
    if (response.status === 413 || code === "EntityTooLarge")
      return new DomainError("FILE_TOO_LARGE", `The object service rejected ${subject} as too large.`);
    if (response.status >= 500 || response.status === 429)
      return new DomainError(
        "RESOURCE_UNAVAILABLE",
        `The object service failed ${operation} for ${subject} (HTTP ${response.status}${code ? ` ${code}` : ""}).`,
        { context: { retryable: true } },
      );
    return new DomainError(
      "PROVIDER_REJECTED",
      `The object service rejected ${operation} for ${subject} (HTTP ${response.status}${code ? ` ${code}` : ""}): ${message}`,
    );
  }
}

function metadataFrom(headers: Headers, sizeBytes: number): ObjectMetadata {
  const lastModified = headers.get("last-modified");
  const parsed = lastModified === null ? Number.NaN : Date.parse(lastModified);
  return {
    sizeBytes,
    etag: unquote(headers.get("etag")),
    contentType: headers.get("content-type"),
    lastModified: Number.isNaN(parsed) ? null : new Date(parsed).toISOString(),
  };
}

/**
 * Parse a ListObjectsV2 XML response. Entries without a key are skipped, an
 * unparseable modification time becomes null, and the continuation token is
 * only reported when the page is marked truncated.
 *
 * @param xml - Raw response body from the object service
 * @returns Objects, common prefixes and paging state extracted from the body
 */
export function parseListing(xml: string): ListPage {
  const objects: ListedObject[] = [];
  for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/gu)) {
    const body = match[1] ?? "";
    const key = xmlValue(body, "Key");
    if (key === undefined) continue;
    const lastModified = xmlValue(body, "LastModified");
    const parsed = lastModified === undefined ? Number.NaN : Date.parse(lastModified);
    objects.push({
      key,
      sizeBytes: Number(xmlValue(body, "Size") ?? "0"),
      etag: unquote(xmlValue(body, "ETag") ?? null),
      lastModified: Number.isNaN(parsed) ? null : new Date(parsed).toISOString(),
    });
  }
  const commonPrefixes: string[] = [];
  for (const match of xml.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/gu)) {
    const prefix = xmlValue(match[1] ?? "", "Prefix");
    if (prefix !== undefined) commonPrefixes.push(prefix);
  }
  const listResult = xml.replace(/<Contents>[\s\S]*?<\/Contents>|<CommonPrefixes>[\s\S]*?<\/CommonPrefixes>/gu, "");
  const truncated = xmlValue(listResult, "IsTruncated") === "true";
  const next = xmlValue(listResult, "NextContinuationToken");
  return { objects, commonPrefixes, isTruncated: truncated, nextContinuationToken: truncated ? (next ?? null) : null };
}

function xmlValue(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "u").exec(xml);
  if (match === null) return xml.includes(`<${tag}/>`) ? "" : undefined;
  return decodeXml(match[1] ?? "");
}

function decodeXml(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/gu, (_whole, entity: string) => {
    if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[entity] ?? "";
  });
}

function unquote(etag: string | null): string | null {
  if (etag === null) return null;
  return etag.replace(/^"(.*)"$/u, "$1");
}

function parseLength(value: string | null): number | null {
  if (value === null || !/^\d+$/u.test(value)) return null;
  return Number(value);
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

function displayKey(key: string): string {
  return key === "" ? "/mnt/archil" : `/mnt/archil/${key}`;
}

function transportReason(error: unknown): string {
  if (error instanceof Error && error.name === "TimeoutError") return "the request timed out";
  return "a network error interrupted the request";
}

function requestBody(body: RequestBody | undefined): { body?: BodyInit; duplex?: "half" } {
  if (body === undefined) return {};
  if (body instanceof Uint8Array) return { body: new Uint8Array(body) };
  return { body: body.stream(), duplex: "half" };
}

function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream({ start: (controller) => controller.close() });
}

function escapeXml(value: string): string {
  return value.replace(
    /[&<>"']/gu,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char] ?? char,
  );
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

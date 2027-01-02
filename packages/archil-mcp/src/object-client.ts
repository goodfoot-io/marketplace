/**
 * Native object access to the configured disk through Archil's S3-compatible
 * API.
 *
 * The SDK's object helpers buffer whole responses, so reads here stream the
 * body and abort as soon as it exceeds the caller's bound. Requests carry the
 * API key as a bearer credential to the configured object endpoint only:
 * redirects are never followed. Reads retry transient failures. A byte write
 * whose outcome is hidden (5xx, transport failure or budget abort) is settled
 * by reading the object back: success is reported when the bytes landed, the
 * identical PUT is resent, within a bound and with backoff, only while each
 * read proves the previous attempt did not apply, and the outcome is reported
 * as unknown, with the MD5s to compare, only when neither the new bytes nor
 * the expected prior state is there. Streaming writes and multipart
 * completion are never replayed here.
 *
 * Every tool call runs within one `OperationBudget` (30 seconds by default)
 * that covers all of its requests, retries, metadata checks and pagination.
 * A read that exhausts the budget fails with FILE_OPERATION_TIMEOUT.
 *
 * @summary Bounded, retrying S3-compatible object client for the disk with a shared per-operation time budget
 */

import { createHash } from "node:crypto";
import { DomainError, sanitize } from "./errors.js";
import type { Logger } from "./logging.js";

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
  /** Optional diagnostics log for ambiguous mutation failures and write settlement. */
  logger?: Logger;
  /** Most PUTs one settled byte write may send, the first included. Defaults to {@link WRITE_MAX_ATTEMPTS}. */
  writeAttempts?: number;
}

/** Longest one attempt of a metadata request may take before it is abandoned and retried. */
const ATTEMPT_MS = 10_000;

/** Budget kept after an ambiguous write abort so one verification read can still settle it. */
const WRITE_VERIFY_RESERVE_MS = 3_000;

/** Delay before the first resend of a byte PUT whose verification proved it did not apply; it doubles per resend. */
const WRITE_RETRY_BACKOFF_MS = 500;

/**
 * Most PUTs one settled byte write sends, the first included. Every resend
 * needs a read-back proving the previous attempt did not apply. It stays at
 * one resend until measurement shows a single resend leaves proven
 * not-applied writes unabsorbed.
 */
export const WRITE_MAX_ATTEMPTS = 2;

/**
 * Whether the ETag the object service returns after a single PUT is the MD5
 * of the bytes sent, so an OUTCOME_UNKNOWN recovery may offer stat_file's
 * ETag as the comparison. Set true only once the live check in
 * `tests/live/files.test.ts` has passed against the service.
 */
export const STAT_ETAG_EQUALS_PUT_MD5 = false;

/** The file tool a settled write serves, named in its `write.settled` event. */
export type WriteTool = "write_file" | "edit_file";

/** What one verification read after an ambiguous PUT saw at the key. */
export type WriteObservation =
  | { state: "content"; md5: string; sizeBytes: number }
  | { state: "absent" }
  | { state: "tooLarge"; sizeBytes: number | null }
  | { state: "unreadable"; reason: string };

/**
 * How a write that hit at least one ambiguous failure ended: `applied`
 * without a resend, `resent` and landed, proven `notApplied`, or `unknown`.
 */
export interface Settlement {
  outcome: "applied" | "resent" | "notApplied" | "unknown";
  resends: number;
  /**
   * HTTP status of each ambiguous failure in order, comma-separated, with
   * `transport` for a failure that had no response; a log field holds one value.
   */
  statuses: string;
}

/** Context a byte write carries into settlement. */
export interface WriteContext {
  /** Content the file held before this write, read in the same operation; proves a resend safe. */
  prior?: Uint8Array;
  /**
   * ETag of the object that read returned, unquoted as stat_file reports it,
   * so an OUTCOME_UNKNOWN can offer stat_file's ETag as the comparison.
   */
  priorEtag?: string;
  /** The file tool making the write. */
  tool?: WriteTool;
  /** Whether the caller's expectedEtag guard was checked against `prior`. */
  guarded?: boolean;
}

/**
 * Lowercase hex MD5 of `bytes`: the content fingerprint read_file reports
 * as `contentMd5` and that expectedEtag is compared with.
 *
 * @param bytes - Content to hash
 * @returns 32 lowercase hex digits
 */
export function md5Hex(bytes: Uint8Array): string {
  return createHash("md5").update(bytes).digest("hex");
}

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
   * Create a signal tied to the remaining budget, optionally keeping `reserveMs`
   * back so later work can still run. Always at least 1 ms so an exhausted
   * budget still yields a signal that aborts promptly.
   *
   * @param reserveMs - Budget to leave unallocated, for example for a verification read
   * @returns Signal that aborts with a TimeoutError when the allocated budget elapses
   */
  signal(reserveMs = 0): AbortSignal {
    return AbortSignal.timeout(Math.max(1, this.remainingMs() - Math.max(0, reserveMs)));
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

  /**
   * The budget's length as an adjective, to three significant figures: `30-second`, `1.5-second`.
   *
   * @returns The total budget in seconds with a `-second` suffix
   */
  durationText(): string {
    return `${Number((this.totalMs / 1000).toPrecision(3))}-second`;
  }

  /**
   * The error for a read that ran out of this budget. Only reads use it: their
   * failure changes nothing, which the message says.
   *
   * @param operation - S3 operation name
   * @param subject - Path shown to the user
   * @returns FILE_OPERATION_TIMEOUT
   */
  timeout(operation: string, subject: string): DomainError {
    return new DomainError(
      "FILE_OPERATION_TIMEOUT",
      `${operation} for ${subject} did not finish within the ${this.durationText()} file operation budget. Nothing was changed.`,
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

/** One key a DeleteObjects request did not delete. */
export interface KeyFailure {
  key: string;
  error: DomainError;
}

/** Bytes of one ranged read: a suffix (`readTail`) or a bounded slice (`readSlice`). */
export type RangeRead =
  | {
      kind: "ok";
      bytes: Uint8Array;
      /** Offset of the first returned byte within the object. */
      start: number;
      /** The whole object's size at the time of this response. */
      totalBytes: number;
      metadata: ObjectMetadata;
    }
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

/** Details of a failed mutation kept for error context and logs. */
interface MutationFailureInfo {
  status: number | null;
  code: string;
  message: string;
  retryAfter: string | null;
  retryAfterMs: number | null;
  transport: string | null;
}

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
/** Per-key DeleteObjects error codes that describe a temporary condition. */
const RETRYABLE_KEY_CODES: ReadonlySet<string> = new Set(["InternalError", "ServiceUnavailable", "SlowDown"]);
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
   * @param totalMs - A shorter budget for this operation; the configured one is the ceiling
   * @returns Fresh budget whose deadline is the shorter of the two from now
   */
  budget(totalMs = this.budgetMs): OperationBudget {
    return new OperationBudget(Math.min(this.budgetMs, totalMs));
  }

  /**
   * The configured budget of one operation.
   *
   * @returns Milliseconds
   */
  get operationBudgetMs(): number {
    return this.budgetMs;
  }

  /**
   * A PUT signal that leaves room inside the operation budget for a verification read.
   *
   * @param budget - Shared deadline for the write operation
   * @returns Signal aborting the PUT before the budget ends, with a reserve capped to a quarter of small budgets
   */
  private writeSignal(budget: OperationBudget): AbortSignal {
    return budget.signal(this.writeReserve(budget));
  }

  /**
   * Budget a write keeps back for the verification read that settles it.
   *
   * @param budget - Shared deadline for the write operation
   * @returns The verification reserve, capped to a quarter of what remains
   */
  private writeReserve(budget: OperationBudget): number {
    return Math.min(WRITE_VERIFY_RESERVE_MS, Math.floor(budget.remainingMs() / 4));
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
   * Read at most `maxBytes` starting at byte `offset`, optionally only while
   * the object's ETag still matches `ifMatch`. Uses an open-ended range and
   * stops reading the body once `maxBytes` arrive. Transient failures retry
   * from the same range.
   *
   * @param key - Object key relative to the disk root, without a leading slash
   * @param offset - First byte to read, from 0
   * @param maxBytes - Largest number of bytes to return
   * @param budget - Shared deadline covering every attempt and backoff
   * @param ifMatch - ETag the object must still have; null or omitted disables the check
   * @returns The bytes, their starting offset, the whole object's declared size when known, metadata, `notFound`, or `changed`
   */
  async readRange(
    key: string,
    offset: number,
    maxBytes: number,
    budget: OperationBudget,
    ifMatch?: string | null,
  ): Promise<
    | { kind: "ok"; bytes: Uint8Array; offset: number; totalBytes: number | null; metadata: ObjectMetadata }
    | { kind: "notFound" }
    | { kind: "changed" }
  > {
    return this.withReadRetries("GetObject", key, budget, async () => {
      const headers: Record<string, string> = {};
      if (offset > 0) headers.range = `bytes=${offset}-`;
      if (ifMatch !== undefined && ifMatch !== null) headers["if-match"] = `"${ifMatch}"`;
      const response = await this.request("GET", key, budget.signal(), { headers });
      if (response.status === 404) {
        await discard(response);
        return { kind: "notFound" } as const;
      }
      if (response.status === 412) {
        await discard(response);
        return { kind: "changed" } as const;
      }
      if (response.status === 416) {
        await discard(response);
        const totalBytes = offset;
        return {
          kind: "ok",
          bytes: new Uint8Array(),
          offset,
          totalBytes,
          metadata: { sizeBytes: totalBytes, etag: ifMatch ?? null, contentType: null, lastModified: null },
        } as const;
      }
      if (!response.ok) throw await this.failure("GetObject", key, response);
      const partial = response.status === 206;
      if (offset > 0 && !partial) {
        await discard(response);
        throw new DomainError("PROVIDER_REJECTED", `The object service ignored the byte range for ${displayKey(key)}.`);
      }
      const range = partial ? /\/(\d+)$/u.exec(response.headers.get("content-range") ?? "") : null;
      const declared = parseLength(response.headers.get("content-length"));
      const total = partial ? Number(range?.[1] ?? Number.NaN) : (declared ?? Number.NaN);
      const totalBytes = Number.isNaN(total) ? null : total;
      const chunks: Uint8Array[] = [];
      let received = 0;
      const reader = response.body?.getReader();
      if (reader !== undefined) {
        let done = false;
        while (received < maxBytes) {
          const next = await reader.read();
          if (next.done) {
            done = true;
            break;
          }
          const value = next.value;
          const take = Math.min(value.byteLength, maxBytes - received);
          chunks.push(take === value.byteLength ? value : value.subarray(0, take));
          received += take;
          if (take < value.byteLength) break;
        }
        if (!done) await reader.cancel().catch(() => undefined);
      }
      const bytes = new Uint8Array(received);
      let position = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, position);
        position += chunk.byteLength;
      }
      const metadata = metadataFrom(response.headers, totalBytes ?? received);
      return {
        kind: "ok",
        bytes,
        offset,
        totalBytes: totalBytes ?? (received < maxBytes ? received : null),
        metadata,
      } as const;
    });
  }

  /**
   * Read the last `bytes` bytes of `key` with a suffix range (`bytes=-N`). The
   * size comes from `Content-Range`, so no HEAD is needed. A 416 reads as an
   * empty object. A 200 is accepted only when its whole body fits the
   * requested span; a longer one means the range was ignored and is refused
   * with PROVIDER_REJECTED, its body cancelled, as is a 206 that does not end
   * at the object's last byte. Transient failures retry.
   *
   * @param key - Object key relative to the disk root, without a leading slash
   * @param bytes - Most bytes to return from the end, at least 1
   * @param budget - Shared deadline covering every attempt and backoff
   * @returns The bytes, where they start, the object's size and metadata, or `notFound`
   */
  async readTail(key: string, bytes: number, budget: OperationBudget): Promise<RangeRead> {
    return this.rangedRead(key, { header: `bytes=-${bytes}`, start: null, span: bytes }, budget);
  }

  /**
   * Read bytes `[start, endExclusive)` of `key` with a bounded range
   * (`bytes=a-b`). Callers keep `endExclusive` at or below a size they
   * already observed. A 416 reads as an empty object. A 200 is accepted only
   * as the whole object when `start` is 0 and it fits the span, or, with its
   * body discarded, as proof that the object is no longer than `start` (the
   * service answers a range past the end with the whole body); any other 200
   * is refused with PROVIDER_REJECTED. Transient failures retry.
   *
   * @param key - Object key relative to the disk root, without a leading slash
   * @param start - First byte to read
   * @param endExclusive - Byte after the last one to read; greater than `start`
   * @param budget - Shared deadline covering every attempt and backoff
   * @returns The bytes, where they start, the object's size and metadata, or `notFound`
   */
  async readSlice(key: string, start: number, endExclusive: number, budget: OperationBudget): Promise<RangeRead> {
    return this.rangedRead(
      key,
      { header: `bytes=${start}-${endExclusive - 1}`, start, span: endExclusive - start },
      budget,
    );
  }

  /**
   * One suffix or bounded ranged GET, checked against what was asked for.
   *
   * @param key - Object key relative to the disk root, without a leading slash
   * @param range - The `Range` header, the first byte asked for (null for a suffix) and the most bytes asked for
   * @param range.header - The `Range` header value
   * @param range.start - First byte of a bounded range; null for a suffix range
   * @param range.span - Most bytes the range covers
   * @param budget - Shared deadline covering every attempt and backoff
   * @returns The bytes with their position and the object's size, or `notFound`
   */
  private async rangedRead(
    key: string,
    range: { header: string; start: number | null; span: number },
    budget: OperationBudget,
  ): Promise<RangeRead> {
    return this.withReadRetries("GetObject", key, budget, async () => {
      const response = await this.request("GET", key, budget.signal(), { headers: { range: range.header } });
      if (response.status === 404) {
        await discard(response);
        return { kind: "notFound" } as const;
      }
      if (response.status === 416) {
        await discard(response);
        // An unsatisfiable range reads as an empty object, or as the size the service names.
        const named = /^bytes \*\/(\d+)$/u.exec(response.headers.get("content-range") ?? "");
        const totalBytes = named === null ? 0 : Number(named[1]);
        return {
          kind: "ok",
          bytes: new Uint8Array(),
          start: range.start ?? totalBytes,
          totalBytes,
          metadata: metadataFrom(response.headers, totalBytes),
        } as const;
      }
      if (!response.ok) throw await this.failure("GetObject", key, response);
      const declared = parseLength(response.headers.get("content-length"));
      if (response.status === 200) {
        const start = range.start ?? 0;
        // The live service answers a range that starts past the end with 200 and the whole body.
        if (declared !== null && start > 0 && declared <= start) {
          await discard(response);
          return {
            kind: "ok",
            bytes: new Uint8Array(),
            start,
            totalBytes: declared,
            metadata: metadataFrom(response.headers, declared),
          } as const;
        }
        if (declared === null || start > 0 || declared > range.span) {
          await discard(response);
          throw ignoredRange(key);
        }
        const bytes = await readExactly(response, declared, key);
        return {
          kind: "ok",
          bytes,
          start: 0,
          totalBytes: declared,
          metadata: metadataFrom(response.headers, declared),
        };
      }
      const content = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(response.headers.get("content-range") ?? "");
      const first = Number(content?.[1] ?? Number.NaN);
      const last = Number(content?.[2] ?? Number.NaN);
      const totalBytes = Number(content?.[3] ?? Number.NaN);
      const expectedFirst = range.start ?? Math.max(0, totalBytes - range.span);
      // A satisfiable range is answered in full: through the end for a suffix, to the range's end or the
      // object's for a slice. Callers rely on it, so a tail window always holds every byte asked for.
      const expectedLast = Math.min(expectedFirst + range.span, totalBytes) - 1;
      if (response.status !== 206 || content === null || first !== expectedFirst || last !== expectedLast) {
        await discard(response);
        throw ignoredRange(key);
      }
      const bytes = await readExactly(response, last - first + 1, key);
      return { kind: "ok", bytes, start: first, totalBytes, metadata: metadataFrom(response.headers, totalBytes) };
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
   * Replace `key` with `bytes`. A write that fails ambiguously is settled by
   * reading the object back: success when the bytes landed, a resend (up to
   * the attempt bound, with backoff) only while each read-back proves the
   * previous attempt did not apply, WRITE_NOT_APPLIED when proven not applied
   * but not resent, and OUTCOME_UNKNOWN with the fingerprints to compare
   * otherwise. Each settled write logs one `write.settled` event.
   *
   * @param key - Object key relative to the disk root, without a leading slash
   * @param bytes - Complete new file content
   * @param mode - POSIX permission bits for the file, sent in octal
   * @param budget - Shared deadline; the write is not sent when it is already exhausted
   * @param options - Write context: the prior content, the tool and whether a guard was checked
   * @returns The ETag of the written object, or null when the service sent none
   */
  async put(
    key: string,
    bytes: Uint8Array,
    mode: number,
    budget = this.budget(),
    options: WriteContext = {},
  ): Promise<{ etag: string | null }> {
    if (budget.exhausted)
      throw new DomainError(
        "FILE_OPERATION_TIMEOUT",
        `The file operation budget ran out before ${displayKey(key)} was sent. Nothing was written.`,
      );
    const written = await this.putObject(key, bytes, {
      mode,
      signal: this.writeSignal(budget),
      budget,
      ...options,
    });
    if (written.kind === "exists") throw new DomainError("WRITE_CONFLICT", `${displayKey(key)} already exists.`);
    return { etag: written.etag };
  }

  /**
   * One PutObject request. `body` is either the bytes or a stream of exactly
   * `length` bytes. With `ifNoneMatch`, an existing file or directory at `key`
   * is left alone and reported as `exists`. A byte body with a `budget` is
   * settled by verification and proven resends; a streaming body, or a call
   * without a budget, is never replayed here, and a transport failure or 5xx
   * is OUTCOME_UNKNOWN marked retryable for callers that can safely send the
   * same bytes again.
   *
   * @param key - Object key relative to the disk root, without a leading slash
   * @param body - Bytes to store, or a stream of exactly `length` bytes
   * @param options - Request settings, plus the write context of a settled byte PUT
   * @param options.mode - POSIX permission bits for the file, sent in octal
   * @param options.signal - Aborts the first request, typically derived from the operation budget
   * @param options.ifNoneMatch - When true, the write is refused if anything already exists at `key`
   * @param options.budget - Operation budget enabling verified settlement of a byte PUT
   * @returns `written` with the new ETag, or `exists` when `ifNoneMatch` found an existing entry
   */
  async putObject(
    key: string,
    body: Uint8Array | StreamBody,
    options: WriteContext & {
      mode: number;
      signal: AbortSignal;
      ifNoneMatch?: boolean;
      budget?: OperationBudget;
    },
  ): Promise<{ kind: "written"; etag: string | null } | { kind: "exists" }> {
    const headers: Record<string, string> = {
      "content-type": "application/octet-stream",
      ...this.ownership(options.mode),
    };
    if (options.ifNoneMatch === true) headers["if-none-match"] = "*";
    if (!(body instanceof Uint8Array)) headers["content-length"] = String(body.length);
    if (body instanceof Uint8Array && options.budget !== undefined)
      return await this.putObjectSettled(key, body, headers, options, options.budget);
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
   * Put fixed bytes, settling each ambiguous failure by reading the object
   * back. The same bytes are resent only while that read proves the previous
   * attempt did not apply (the object holds `prior`, or is absent with no
   * prior), up to the attempt bound, after a backoff that honours Retry-After
   * and leaves the verification reserve inside the budget. A late-applied
   * earlier attempt carries the same bytes, so a resend cannot corrupt the
   * file; it can still overwrite a third party's later write, which no
   * conditional PUT can prevent.
   *
   * @param key - Object key relative to the disk root
   * @param bytes - Complete new content
   * @param headers - Request headers already built for the PUT
   * @param options - Request settings and write context
   * @param options.signal - Aborts the first PUT
   * @param options.ifNoneMatch - When true, the write is refused if anything already exists at the key
   * @param budget - Operation budget shared by the PUTs, verification reads and backoff
   * @returns `written` with the new ETag, or `exists` when `ifNoneMatch` found an existing entry
   */
  private async putObjectSettled(
    key: string,
    bytes: Uint8Array,
    headers: Record<string, string>,
    options: WriteContext & { signal: AbortSignal; ifNoneMatch?: boolean },
    budget: OperationBudget,
  ): Promise<{ kind: "written"; etag: string | null } | { kind: "exists" }> {
    const maxAttempts = Math.max(1, this.options.writeAttempts ?? WRITE_MAX_ATTEMPTS);
    const statuses: (number | null)[] = [];
    const settle = (outcome: Settlement["outcome"], attempts: number): void => {
      if (statuses.length > 0)
        this.logSettlement(options, { outcome, resends: attempts - 1, statuses: formatStatuses(statuses) });
    };
    for (let attempt = 1; ; attempt++) {
      const signal = attempt === 1 ? options.signal : this.writeSignal(budget);
      let outcome: Awaited<ReturnType<ObjectClient["sendPut"]>>;
      try {
        outcome = await this.sendPut(key, bytes, headers, signal);
      } catch (error) {
        settle("unknown", attempt);
        throw error;
      }
      if (outcome.kind === "domain") {
        settle("notApplied", attempt);
        throw outcome.error;
      }
      let info: MutationFailureInfo;
      if (outcome.kind === "response") {
        const response = outcome.response;
        if (response.status === 412 && options.ifNoneMatch === true) {
          await discard(response);
          settle("unknown", attempt);
          return { kind: "exists" };
        }
        if (response.ok) {
          await discard(response);
          settle("resent", attempt);
          return { kind: "written", etag: unquote(response.headers.get("etag")) };
        }
        if (response.status < 500) {
          settle("notApplied", attempt);
          throw await this.mutationFailure("PutObject", key, response);
        }
        info = await this.readMutationFailure(response);
      } else {
        info = outcome.info;
      }
      this.logMutationFailure("PutObject", info);
      statuses.push(info.status);
      const proof = await this.verifyPutOutcome(key, bytes, options.prior, budget);
      if (proof.kind === "applied") {
        settle(attempt === 1 ? "applied" : "resent", attempt);
        return { kind: "written", etag: proof.etag };
      }
      if (proof.kind === "unknown") {
        settle("unknown", attempt);
        throw this.ambiguousMutationError(key, info, { sent: bytes, observation: proof.observation, ...options });
      }
      const delay = info.retryAfterMs ?? WRITE_RETRY_BACKOFF_MS * 2 ** (attempt - 1);
      const notApplied = (detail: string): DomainError => {
        settle("notApplied", attempt);
        return this.notAppliedWriteError(key, info, detail, {
          attempts: attempt,
          waitMs: delay,
          guarded: options.guarded === true,
          sentMd5: md5Hex(bytes),
        });
      };
      if (attempt >= maxAttempts)
        throw notApplied(
          attempt === 1
            ? "A verification read confirmed it did not apply."
            : `A verification read after each of ${attempt} attempts confirmed none applied.`,
        );
      if (delay >= budget.remainingMs() - this.writeReserve(budget))
        throw notApplied("It was not resent because the retry delay exceeds the remaining file operation budget.");
      if (delay > 0) await sleep(delay);
      if (budget.exhausted) throw notApplied("It was not resent because the file operation budget ran out.");
    }
  }

  /**
   * Log how one write that hit an ambiguous failure ended, without its content.
   *
   * @param context - The write's tool, guard and prior
   * @param settlement - Outcome, resend count and failure statuses
   */
  private logSettlement(context: WriteContext, settlement: Settlement): void {
    this.options.logger?.event("write.settled", {
      tool: context.tool ?? null,
      outcome: settlement.outcome,
      resends: settlement.resends,
      statuses: settlement.statuses,
      guarded: context.guarded === true,
      hadPrior: context.prior !== undefined,
    });
  }

  /**
   * Send one PUT of fixed bytes, keeping a transport failure as data so the caller can settle it.
   *
   * @param key - Object key, shown to the user in errors
   * @param bytes - Content to send
   * @param headers - Request headers
   * @param signal - Per-attempt abort signal
   * @returns The response, a definite domain error, or the transport failure details
   */
  private async sendPut(
    key: string,
    bytes: Uint8Array,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<
    | { kind: "response"; response: Response }
    | { kind: "domain"; error: DomainError }
    | { kind: "failed"; info: MutationFailureInfo }
  > {
    try {
      return { kind: "response", response: await this.request("PUT", key, signal, { body: bytes, headers }) };
    } catch (error) {
      if (error instanceof DomainError) return { kind: "domain", error };
      if (isAbort(error)) throw error;
      return { kind: "failed", info: transportFailureInfo(error) };
    }
  }

  /**
   * Read the object back after an ambiguous PUT and classify what it holds.
   *
   * @param key - Object key that was written
   * @param sent - Bytes the PUT sent
   * @param prior - Bytes the file held before the write, when they were read
   * @param budget - Shared deadline for the verification read
   * @returns `applied` when the object holds `sent`; otherwise `notApplied` when it proves the write did not land, else `unknown`, each with what the read saw
   */
  private async verifyPutOutcome(
    key: string,
    sent: Uint8Array,
    prior: Uint8Array | undefined,
    budget: OperationBudget,
  ): Promise<
    { kind: "applied"; etag: string | null } | { kind: "notApplied" | "unknown"; observation: WriteObservation }
  > {
    if (budget.exhausted)
      return {
        kind: "unknown",
        observation: {
          state: "unreadable",
          reason: "the file operation budget ran out before the write could be verified",
        },
      };
    let read: BoundedRead;
    try {
      read = await this.getBounded(key, Math.max(sent.byteLength, prior?.byteLength ?? 0), budget);
    } catch (error) {
      return { kind: "unknown", observation: { state: "unreadable", reason: readBackFailure(error, budget) } };
    }
    if (read.kind === "notFound")
      return { kind: prior === undefined ? "notApplied" : "unknown", observation: { state: "absent" } };
    if (read.kind === "tooLarge")
      return { kind: "unknown", observation: { state: "tooLarge", sizeBytes: read.sizeBytes } };
    if (bytesEqual(read.bytes, sent)) return { kind: "applied", etag: read.metadata.etag };
    const observation: WriteObservation = {
      state: "content",
      md5: md5Hex(read.bytes),
      sizeBytes: read.bytes.byteLength,
    };
    return { kind: prior !== undefined && bytesEqual(read.bytes, prior) ? "notApplied" : "unknown", observation };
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
   * @param operation - S3 operation name, recorded with the failure
   * @param key - Object key, shown to the user in the error message
   * @param send - Issues the request exactly once
   * @returns The response of `send`, whatever its status
   */
  private async mutation(operation: string, key: string, send: () => Promise<Response>): Promise<Response> {
    try {
      return await send();
    } catch (error) {
      if (error instanceof DomainError || isAbort(error)) throw error;
      const info = transportFailureInfo(error);
      this.logMutationFailure(operation, info);
      throw this.ambiguousMutationError(key, info);
    }
  }

  private async mutationFailure(operation: string, key: string, response: Response): Promise<DomainError> {
    if (response.status >= 500) {
      const info = await this.readMutationFailure(response);
      this.logMutationFailure(operation, info);
      return this.ambiguousMutationError(key, info);
    }
    return await this.failure(operation, key, response);
  }

  /**
   * Read a failed mutation's S3 error body and Retry-After header before the response is released.
   *
   * @param response - Non-2xx response with status at least 500
   * @returns Parsed code, message and retry details
   */
  private async readMutationFailure(response: Response): Promise<MutationFailureInfo> {
    const text = await response.text().catch(() => "");
    const retryAfter = response.headers.get("retry-after");
    return {
      status: response.status,
      code: xmlValue(text, "Code") ?? "",
      message: sanitize(xmlValue(text, "Message") ?? response.statusText ?? ""),
      retryAfter,
      retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
      transport: null,
    };
  }

  /**
   * Record an ambiguous mutation failure's HTTP details so SlowDown and InternalError can be told apart.
   *
   * @param operation - S3 operation name
   * @param info - Parsed failure details
   */
  private logMutationFailure(operation: string, info: MutationFailureInfo): void {
    this.options.logger?.event("object.mutation_failed", {
      operation,
      status: info.status,
      code: info.code === "" ? null : info.code,
      retryAfter: info.retryAfter,
      ...(info.transport === null ? {} : { reason: info.transport }),
    });
  }

  /**
   * The error for a mutation that may or may not have applied, carrying S3
   * details and, for a settled byte write, the fingerprints of what was sent,
   * what was there before and what the verification read saw.
   *
   * @param key - Object key, shown to the user
   * @param info - Parsed failure details
   * @param settled - For a settled byte write: the bytes sent, the read-back's observation and the write context
   * @returns OUTCOME_UNKNOWN with retryable context
   */
  private ambiguousMutationError(
    key: string,
    info: MutationFailureInfo,
    settled?: WriteContext & { sent: Uint8Array; observation: WriteObservation },
  ): DomainError {
    const subject = displayKey(key);
    const base =
      info.status === null
        ? `The write to ${subject} may or may not have been applied: ${info.transport ?? "the request failed"}.`
        : `The object service failed while writing ${subject} (${formatMutationFailure(info)}); the write may or may not have been applied.`;
    if (settled === undefined)
      return new DomainError("OUTCOME_UNKNOWN", base, {
        recovery: "Inspect the file with stat_file or read_file before retrying.",
        context: mutationContext(info),
      });
    const sentMd5 = md5Hex(settled.sent);
    const beforeMd5 = settled.prior === undefined ? undefined : md5Hex(settled.prior);
    const preWriteEtag = decisiveEtag(settled.priorEtag, sentMd5, beforeMd5);
    return new DomainError(
      "OUTCOME_UNKNOWN",
      `${base} The outcome could not be verified: ${observationReason(settled.observation, settled.prior !== undefined)}.`,
      {
        recovery: unknownRecovery(sentMd5, beforeMd5, preWriteEtag, settled),
        context: {
          // A blind retry is safe only when the guard would refuse it after a landing, or it would change nothing.
          ...mutationContext(info, settled.guarded === true || beforeMd5 === sentMd5),
          sentMd5,
          ...(beforeMd5 === undefined ? {} : { beforeMd5 }),
          ...(preWriteEtag === undefined ? {} : { preWriteEtag }),
          ...observationContext(settled.observation),
        },
      },
    );
  }

  /**
   * The error for a write that verification reads proved did not land.
   *
   * @param key - Object key, shown to the user
   * @param info - Parsed details of the last failed PUT
   * @param detail - Why no further resend was made
   * @param retry - Attempts made, the wait before a retry, and whether the call was guarded
   * @param retry.attempts - PUTs sent, the first included
   * @param retry.waitMs - Delay the service asked for, or the next backoff
   * @param retry.guarded - Whether the caller passed expectedEtag
   * @param retry.sentMd5 - MD5 of the bytes sent, so a later refusal can be recognised as this write landing late
   * @returns WRITE_NOT_APPLIED with retryable context, `attempts`, `waitSeconds` and `sentMd5`
   */
  private notAppliedWriteError(
    key: string,
    info: MutationFailureInfo,
    detail: string,
    retry: { attempts: number; waitMs: number; guarded: boolean; sentMd5: string },
  ): DomainError {
    const subject = displayKey(key);
    const base =
      info.status === null
        ? `The write to ${subject} was not applied: ${info.transport ?? "the request failed"}.`
        : `The object service failed while writing ${subject} (${formatMutationFailure(info)}); the write was not applied.`;
    const waitSeconds = Math.max(1, Math.ceil(retry.waitMs / 1000));
    const wait = `wait ${waitSeconds} ${waitSeconds === 1 ? "second" : "seconds"}`;
    return new DomainError("WRITE_NOT_APPLIED", `${base} ${detail}`, {
      recovery: retry.guarded
        ? `Nothing was written, so a retry is safe: ${wait}, then call again with the same expectedEtag.`
        : `Nothing was written, so a retry is safe: ${wait}, then call again.`,
      context: { ...mutationContext(info), attempts: retry.attempts, waitSeconds, sentMd5: retry.sentMd5 },
    });
  }

  async delete(key: string, budget = this.budget()): Promise<void> {
    const response = await this.request("DELETE", key, budget.signal());
    await discard(response);
    if (!response.ok && response.status !== 404) throw await this.failure("DeleteObject", key, response);
  }

  /**
   * Send one DeleteObjects request, resending keys whose failure looks
   * temporary. A resend is safe: a key that is already gone counts as deleted.
   *
   * No reported failure does not prove a key is gone: Archil also accepts, and
   * ignores, a directory that still has contents and a path through a symbolic
   * link. List afterwards to find out.
   *
   * @param keys - 1 to 1,000 keys; a directory's ends in a slash
   * @param budget - Shared deadline covering every attempt and backoff
   * @returns The keys that failed; RESOURCE_UNAVAILABLE ones may or may not have been deleted
   * @throws {DomainError} When the service refuses the request as a whole
   */
  async deleteObjects(keys: readonly string[], budget: OperationBudget): Promise<KeyFailure[]> {
    const failed: KeyFailure[] = [];
    let pending = keys;
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        const backoff = 250 * 2 ** (attempt - 1);
        if (budget.remainingMs() <= backoff) break;
        await sleep(backoff);
      }
      let status: number;
      let text: string;
      try {
        const response = await this.request("POST", "", budget.attemptSignal(), {
          query: "delete",
          headers: { "content-type": "application/xml" },
          body: Buffer.from(deleteRequestXml(pending), "utf8"),
        });
        if (!response.ok) {
          const failure = await this.failure("DeleteObjects", "", response);
          if (failure.context.retryable === true) continue;
          throw failure;
        }
        status = response.status;
        text = await response.text();
      } catch (error) {
        if (error instanceof DomainError) throw error;
        continue;
      }
      if (!/<DeleteResult[\s/>]/u.test(text))
        throw new DomainError(
          "PROVIDER_REJECTED",
          `The object service answered DeleteObjects with something other than a delete result (HTTP ${status}).`,
          { recovery: "Check the configured object endpoint (--s3-base-url), and list the paths to see what is left." },
        );
      const retry: string[] = [];
      for (const match of text.matchAll(/<Error>([\s\S]*?)<\/Error>/gu)) {
        const entry = match[1] ?? "";
        const key = xmlValue(entry, "Key") ?? "";
        const code = xmlValue(entry, "Code") ?? "";
        if (RETRYABLE_KEY_CODES.has(code)) retry.push(key);
        else failed.push({ key, error: keyFailure(key, code, sanitize(xmlValue(entry, "Message") ?? "")) });
      }
      pending = retry;
      if (pending.length === 0) return failed;
    }
    return [
      ...failed,
      ...pending.map((key) => ({
        key,
        error: new DomainError(
          "RESOURCE_UNAVAILABLE",
          "The object service did not answer the delete, so it may or may not have happened.",
        ),
      })),
    ];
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
        `${subject} is a symbolic link or special file, which the object API cannot read.`,
      );
    if (response.status === 409 && code === "OperationAborted" && /blocks the path/iu.test(message))
      return new DomainError(
        "NOT_DIRECTORY",
        `A file or symbolic link already exists where ${subject} needs a parent directory.`,
        {
          recovery: "Choose a path whose parent directories are real directories, or remove what blocks it first.",
        },
      );
    if (response.status === 409 && code === "OperationAborted" && /delegation/iu.test(message))
      return delegationConflict(subject, code, message);
    if (response.status === 409 && code === "OperationAborted")
      return new DomainError("IS_DIRECTORY", `${subject} names an existing directory.`);
    if (response.status === 409) return delegationConflict(subject, code || "conflict", message);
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

/**
 * The body of a DeleteObjects request. Control characters are written as
 * character references: an XML parser would otherwise turn a carriage return
 * in a file name into a newline and name another file.
 *
 * @param keys - Keys to delete
 * @returns The XML document, asking for failures only
 */
function deleteRequestXml(keys: readonly string[]): string {
  const objects = keys.map((key) => {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: file names may hold them, and they must be escaped
    const escaped = key.replace(/[&<>\u0000-\u001f\u007f-\u009f]/gu, (char) => `&#${char.charCodeAt(0)};`);
    return `<Object><Key>${escaped}</Key></Object>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>${objects.join("")}</Delete>`;
}

/**
 * The error for one key a DeleteObjects response refused.
 *
 * @param key - The refused key
 * @param code - Its S3 error code
 * @param message - Its S3 error message, sanitized
 * @returns DELEGATION_CONFLICT under another client's checkout, RESERVED_PATH for `.archil`, otherwise PROVIDER_REJECTED
 */
function keyFailure(key: string, code: string, message: string): DomainError {
  const subject = displayKey(key);
  if (code === "OperationAborted" && /delegation/iu.test(message)) return delegationConflict(subject, code, message);
  if (/reserved/iu.test(message))
    return new DomainError("RESERVED_PATH", `${subject} is in the reserved .archil namespace.`);
  return new DomainError("PROVIDER_REJECTED", `The object service refused to delete ${subject} (${code}): ${message}`);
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

/**
 * A request refused because a mounted client holds a checkout over the key.
 * The service's own text, which names raw client and inode IDs, goes to
 * `context.detail` for operators; the message says only what an agent can
 * use. The file tools rebuild message and recovery with the holders' names.
 *
 * @param subject - The key as shown to the user
 * @param code - The S3 error code
 * @param message - The S3 error message
 * @returns DELEGATION_CONFLICT carrying `detail`
 */
function delegationConflict(subject: string, code: string, message: string): DomainError {
  return new DomainError(
    "DELEGATION_CONFLICT",
    `${subject} is inside a checkout another client holds, so the object service refused the request. No forced checkout was attempted.`,
    { context: { detail: `${code}: ${message}` } },
  );
}

function unquote(etag: string | null): string | null {
  if (etag === null) return null;
  return etag.replace(/^"(.*)"$/u, "$1");
}

function parseLength(value: string | null): number | null {
  if (value === null || !/^\d+$/u.test(value)) return null;
  return Number(value);
}

/**
 * Read a response body that must hold exactly `length` bytes, cancelling it as
 * soon as more arrive.
 *
 * @param response - Response whose body is read
 * @param length - Bytes the body must hold
 * @param key - Object key, shown in the error message
 * @returns The body's bytes
 * @throws {DomainError} Retryable RESOURCE_UNAVAILABLE when the body ends short, PROVIDER_REJECTED when it runs long
 */
async function readExactly(response: Response, length: number, key: string): Promise<Uint8Array> {
  const bytes = new Uint8Array(length);
  let received = 0;
  const reader = response.body?.getReader();
  if (reader !== undefined) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (received + value.byteLength > length) {
        await reader.cancel().catch(() => undefined);
        throw ignoredRange(key);
      }
      bytes.set(value, received);
      received += value.byteLength;
    }
  }
  if (received < length)
    throw new DomainError(
      "RESOURCE_UNAVAILABLE",
      `The object service ended the body of ${displayKey(key)} after ${received} of ${length} bytes.`,
      { context: { retryable: true } },
    );
  return bytes;
}

function ignoredRange(key: string): DomainError {
  return new DomainError(
    "PROVIDER_REJECTED",
    `The object service ignored the byte range for ${displayKey(key)}; nothing beyond the requested bytes was read.`,
  );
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

function transportFailureInfo(error: unknown): MutationFailureInfo {
  return {
    status: null,
    code: "",
    message: "",
    retryAfter: null,
    retryAfterMs: null,
    transport: transportReason(error),
  };
}

function formatMutationFailure(info: MutationFailureInfo): string {
  const parts = [`HTTP ${info.status ?? "unknown"}`];
  if (info.code !== "") parts.push(info.code);
  let detail = parts.join(" ");
  if (info.message !== "") detail += `: ${info.message}`;
  if (info.retryAfter !== null) detail += ` (Retry-After: ${info.retryAfter})`;
  return detail;
}

/**
 * Error context for a failed mutation: whether a retry is safe and the object service's details.
 *
 * @param info - Parsed failure details
 * @param retryable - Whether sending the same call again is safe; omitted from the context when false
 * @returns Context fields for the DomainError
 */
function mutationContext(info: MutationFailureInfo, retryable = true): Record<string, unknown> {
  return {
    ...(retryable ? { retryable: true } : {}),
    ...(info.status === null ? {} : { status: info.status }),
    ...(info.code === "" ? {} : { s3Code: info.code }),
    ...(info.message === "" ? {} : { s3Message: info.message }),
    ...(info.retryAfter === null ? {} : { retryAfter: info.retryAfter }),
  };
}

/**
 * The failure statuses of a settled write as one log value.
 *
 * @param statuses - HTTP status per ambiguous failure, null when there was no response
 * @returns Comma-separated statuses, `transport` for a failure with no response
 */
function formatStatuses(statuses: readonly (number | null)[]): string {
  return statuses.map((status) => (status === null ? "transport" : String(status))).join(",");
}

/**
 * Why a verification read failed, worded without any claim about the write
 * it was checking: a read error's own message can say "Nothing was changed",
 * which is true of the read but not of the write before it.
 *
 * @param error - What the read threw
 * @param budget - The operation budget the read ran under
 * @returns A clause without a trailing period
 */
function readBackFailure(error: unknown, budget: OperationBudget): string {
  if (budget.exhausted || (error instanceof DomainError && error.code === "FILE_OPERATION_TIMEOUT"))
    return `the ${budget.durationText()} file operation budget ran out before the file could be read back`;
  if (error instanceof DomainError) return `reading the file back failed with ${error.code}`;
  return `reading the file back failed: ${transportReason(error)}`;
}

/**
 * Why a verification read could not settle a write.
 *
 * @param observation - What the read saw
 * @param hadPrior - Whether the content before the write was known
 * @returns A clause for the OUTCOME_UNKNOWN message
 */
function observationReason(observation: WriteObservation, hadPrior: boolean): string {
  switch (observation.state) {
    case "absent":
      return "the file was deleted while the write was being verified";
    case "tooLarge":
      return hadPrior
        ? "the file is larger than both the content sent and the content before the write"
        : "the file is larger than the content sent";
    case "unreadable":
      return observation.reason;
    case "content":
      return hadPrior
        ? "the file holds neither the content sent nor the content before the write"
        : "the file holds content other than what was sent";
  }
}

/**
 * The OUTCOME_UNKNOWN context fields describing what the verification read saw.
 *
 * @param observation - What the read saw
 * @returns `observedState` plus `observedMd5`, `observedSizeBytes` or `observedReason` as they apply
 */
function observationContext(observation: WriteObservation): Record<string, unknown> {
  switch (observation.state) {
    case "content":
      return { observedState: "content", observedMd5: observation.md5, observedSizeBytes: observation.sizeBytes };
    case "tooLarge":
      return {
        observedState: "tooLarge",
        ...(observation.sizeBytes === null ? {} : { observedSizeBytes: observation.sizeBytes }),
      };
    case "unreadable":
      return { observedState: "unreadable", observedReason: observation.reason };
    case "absent":
      return { observedState: "absent" };
  }
}

/**
 * The pre-write ETag an OUTCOME_UNKNOWN may offer, or undefined when comparing
 * stat_file's ETag with it cannot tell the outcome: no ETag was read, the
 * content sent equals the content before (the file is the same either way),
 * or the ETag equals the MD5 of the bytes sent, which a landed PUT could
 * leave in place (a stale ETag after a mount write can be that value).
 *
 * @param priorEtag - ETag the write's read returned, unquoted
 * @param sentMd5 - MD5 of the content sent
 * @param beforeMd5 - MD5 of the content before the write, when it was read
 * @returns The ETag to carry as `preWriteEtag`, or undefined
 */
function decisiveEtag(
  priorEtag: string | undefined,
  sentMd5: string,
  beforeMd5: string | undefined,
): string | undefined {
  if (priorEtag === undefined || beforeMd5 === sentMd5 || priorEtag.toLowerCase() === sentMd5) return undefined;
  return priorEtag;
}

/**
 * The recovery for a settled write whose outcome stayed unknown: which values
 * to compare, where to read the current one, and whether a retry is safe.
 *
 * @param sentMd5 - MD5 of the content sent
 * @param beforeMd5 - MD5 of the content before the write, when it was read
 * @param preWriteEtag - ETag before the write when comparing stat_file's with it decides the outcome
 * @param context - Whether the call was guarded
 * @returns Recovery text leading with stat_file against preWriteEtag when there is one, and read_file's Content MD5 as the answer for a mount write or when there is none
 */
function unknownRecovery(
  sentMd5: string,
  beforeMd5: string | undefined,
  preWriteEtag: string | undefined,
  context: WriteContext,
): string {
  if (beforeMd5 === sentMd5)
    return "The content sent equals the content before the write, so the file holds that content either way whether or not the write landed; read_file shows whether anything else changed it.";
  const contentCheck =
    beforeMd5 === undefined
      ? "compare its Content MD5 with sentMd5: equal means the write landed."
      : "compare its Content MD5 with sentMd5 (the write landed) and beforeMd5 (it did not).";
  const parts =
    preWriteEtag === undefined
      ? [`Call read_file and ${contentCheck}`]
      : [
          "Call stat_file: an ETag still equal to preWriteEtag means the write did not land; a different one means a write landed, and read_file's Content MD5 equal to sentMd5 says it was this one.",
          `An ETag reflects only the last object-API write, so for a file a command may have written through the mount, call read_file and ${contentCheck}`,
        ];
  if (STAT_ETAG_EQUALS_PUT_MD5)
    parts.push(
      "stat_file is quicker: its ETag equal to sentMd5 means the write landed, and still equal to beforeMd5 means it did not. An ETag reflects only the last object-API write, so for a file a command may have written through the mount compare read_file's Content MD5 instead.",
    );
  if (context.guarded === true)
    parts.push(
      "Retrying with the same expectedEtag is safe: it is refused with FILE_CHANGED if the first attempt landed.",
    );
  else if (preWriteEtag !== undefined) parts.push("Retry only if it did not land.");
  else if (beforeMd5 !== undefined) parts.push("Retry only if it still equals beforeMd5.");
  else
    parts.push(
      "Write again only if it differs. Passing expectedEtag with the Content MD5 read_file reports makes a retry's outcome decidable.",
    );
  return parts.join(" ");
}

function parseRetryAfter(value: string | null): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^\d+$/u.test(trimmed)) return Number(trimmed) * 1000;
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return null;
  return Math.max(0, parsed - Date.now());
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index++) if (left[index] !== right[index]) return false;
  return true;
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

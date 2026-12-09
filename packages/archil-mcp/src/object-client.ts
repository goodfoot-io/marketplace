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
 */

import { DomainError, sanitize } from "./errors.js";

export interface ObjectClientOptions {
  baseUrl: string;
  diskId: string;
  apiKey: string;
  /** Total budget for one file-tool operation, in milliseconds. Defaults to 30 seconds. */
  operationBudgetMs?: number;
  fetch?: typeof fetch;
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

  /** A signal that aborts when the budget runs out. */
  signal(): AbortSignal {
    return AbortSignal.timeout(Math.max(1, this.remainingMs()));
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

const READ_ATTEMPTS = 3;
const DEFAULT_BUDGET_MS = 30_000;

export class ObjectClient {
  private readonly fetchImpl: typeof fetch;
  private readonly budgetMs: number;

  constructor(private readonly options: ObjectClientOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.budgetMs = options.operationBudgetMs ?? DEFAULT_BUDGET_MS;
  }

  /** Start the budget for one file-tool operation; pass it to every request the operation makes. */
  budget(): OperationBudget {
    return new OperationBudget(this.budgetMs);
  }

  /** Read a whole object, aborting without partial content once it exceeds `maxBytes`. */
  async getBounded(key: string, maxBytes: number, budget = this.budget()): Promise<BoundedRead> {
    return this.withReadRetries("GetObject", key, budget, async () => {
      const response = await this.request("GET", key, budget);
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

  /** Metadata for `key`, or null when absent. */
  async head(key: string, budget = this.budget()): Promise<ObjectMetadata | null> {
    return this.withReadRetries("HeadObject", key, budget, async () => {
      const response = await this.request("HEAD", key, budget);
      if (response.status === 404) return null;
      if (!response.ok) throw await this.failure("HeadObject", key, response);
      return metadataFrom(response.headers, parseLength(response.headers.get("content-length")) ?? 0);
    });
  }

  /** Replace `key` with `bytes`. Not retried: an ambiguous outcome is reported as unknown. */
  async put(key: string, bytes: Uint8Array, mode: number, budget = this.budget()): Promise<{ etag: string | null }> {
    if (budget.exhausted)
      throw new DomainError(
        "FILE_OPERATION_TIMEOUT",
        `The file operation budget ran out before ${displayKey(key)} was sent; nothing was written.`,
      );
    let response: Response;
    try {
      response = await this.request("PUT", key, budget, {
        body: bytes,
        headers: { "content-type": "application/octet-stream", "x-archil-mode": mode.toString(8) },
      });
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError(
        "OUTCOME_UNKNOWN",
        `The write to ${displayKey(key)} may or may not have been applied: ${transportReason(error)}.`,
        { recovery: "Inspect the file with stat_file or read_file before deciding whether to write again." },
      );
    }
    if (!response.ok) {
      if (response.status >= 500)
        throw new DomainError(
          "OUTCOME_UNKNOWN",
          `The object service failed while writing ${displayKey(key)} (HTTP ${response.status}); the write may have been applied.`,
          { recovery: "Inspect the file with stat_file or read_file before deciding whether to write again." },
        );
      throw await this.failure("PutObject", key, response);
    }
    await discard(response);
    return { etag: unquote(response.headers.get("etag")) };
  }

  async delete(key: string, budget = this.budget()): Promise<void> {
    const response = await this.request("DELETE", key, budget);
    await discard(response);
    if (!response.ok && response.status !== 404) throw await this.failure("DeleteObject", key, response);
  }

  /** One ListObjectsV2 page. */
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
      const response = await this.request("GET", "", budget, { query: query.toString() });
      if (!response.ok) throw await this.failure("ListObjectsV2", options.prefix, response);
      return parseListing(await response.text());
    });
  }

  private async request(
    method: "GET" | "HEAD" | "PUT" | "DELETE",
    key: string,
    budget: OperationBudget,
    init: { body?: Uint8Array; headers?: Record<string, string>; query?: string } = {},
  ): Promise<Response> {
    const encoded = key === "" ? "" : `/${key.split("/").map(encodeURIComponent).join("/")}`;
    const url = `${this.options.baseUrl}/${encodeURIComponent(this.options.diskId)}${encoded}${
      init.query ? `?${init.query}` : ""
    }`;
    const response = await this.fetchImpl(url, {
      method,
      redirect: "manual",
      signal: budget.signal(),
      headers: { authorization: `Bearer ${this.options.apiKey}`, ...init.headers },
      ...(init.body === undefined ? {} : { body: new Uint8Array(init.body) }),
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

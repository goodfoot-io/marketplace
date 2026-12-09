/**
 * Opaque, authenticated tokens bound to one server instance.
 *
 * `TokenCodec` seals small payloads (output cursors) with an HMAC keyed by a
 * per-instance secret, so a token from another instance, another execution or
 * a forged one is rejected rather than interpreted. `ContinuationStore` keeps
 * bounded server-side state for paginated queries and binds each token to the
 * exact query that produced it.
 *
 * @summary Authenticated opaque tokens and a bounded store for query continuations
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { DomainError } from "./errors.js";

const MAC_BYTES = 16;

export class TokenCodec {
  private readonly secret = randomBytes(32);

  seal(kind: string, payload: Record<string, string | number>): string {
    const body = Buffer.from(JSON.stringify({ k: kind, ...payload }), "utf8").toString("base64url");
    return `${body}.${this.mac(body)}`;
  }

  /**
   * The payload of a token this codec sealed for `kind`, or undefined.
   *
   * @param kind - Token kind the token must have been sealed for
   * @param token - Opaque token string presented by the client
   * @returns The sealed payload, or undefined when the token is malformed, forged, from another instance or of another kind
   */
  open(kind: string, token: string): Record<string, unknown> | undefined {
    const separator = token.lastIndexOf(".");
    if (separator <= 0) return undefined;
    const body = token.slice(0, separator);
    const mac = Buffer.from(token.slice(separator + 1), "base64url");
    const expected = Buffer.from(this.mac(body), "base64url");
    if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) return undefined;
    let decoded: unknown;
    try {
      decoded = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    } catch {
      return undefined;
    }
    if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) return undefined;
    const record = decoded as Record<string, unknown>;
    return record.k === kind ? record : undefined;
  }

  private mac(body: string): string {
    return createHmac("sha256", this.secret).update(body).digest().subarray(0, MAC_BYTES).toString("base64url");
  }
}

interface StoredContinuation<T> {
  tool: string;
  query: string;
  state: T;
  sizeBytes: number;
  lastUsedAt: number;
}

export interface ContinuationLimits<T> {
  /** Most retained tokens; the least recently used is evicted first. */
  maxTokens: number;
  /** Most retained state across all tokens, as measured by `sizeOf`. */
  maxBytes: number;
  /** A token unused for this long expires. */
  idleMs: number;
  /** Retained size of one state in bytes. Defaults to the UTF-8 length of its JSON. */
  sizeOf?: (state: T) => number;
  now?: () => number;
}

/**
 * Bounded continuation state. Tokens are bound to the tool and query that
 * produced them, expire after an idle period, and are evicted least recently
 * used first when the token count or retained bytes exceed their bounds. A
 * token whose state is gone resolves to CURSOR_EXPIRED.
 */
export class ContinuationStore<T> {
  private readonly entries = new Map<string, StoredContinuation<T>>();
  private retainedBytes = 0;
  private counter = 0;
  private readonly limits: Required<ContinuationLimits<T>>;

  constructor(
    private readonly codec: TokenCodec,
    limits: number | ContinuationLimits<T>,
  ) {
    const given: ContinuationLimits<T> =
      typeof limits === "number"
        ? { maxTokens: limits, maxBytes: Number.POSITIVE_INFINITY, idleMs: Number.POSITIVE_INFINITY }
        : limits;
    this.limits = {
      sizeOf: (state: T) => Buffer.byteLength(JSON.stringify(state) ?? "", "utf8"),
      now: Date.now,
      ...given,
    };
  }

  /**
   * Number of retained tokens and their total state size.
   *
   * @returns The count of retained tokens and the summed state size in bytes
   */
  get usage(): { tokens: number; bytes: number } {
    return { tokens: this.entries.size, bytes: this.retainedBytes };
  }

  issue(tool: string, query: string, state: T): string {
    const now = this.limits.now();
    this.expireIdle(now);
    const id = `${++this.counter}`;
    const sizeBytes = this.limits.sizeOf(state);
    this.entries.set(id, { tool, query, state, sizeBytes, lastUsedAt: now });
    this.retainedBytes += sizeBytes;
    while (this.entries.size > this.limits.maxTokens || this.retainedBytes > this.limits.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.drop(oldest);
    }
    return this.codec.seal("continuation", { i: id });
  }

  /**
   * The state for `token`, which must have been issued for this tool and query.
   * A successful lookup refreshes the token's recency for eviction.
   *
   * @param tool - Tool name the token was issued for
   * @param query - Canonical query text the token was issued for; it must match exactly
   * @param token - Opaque continuation token presented by the client
   * @returns The state stored when the token was issued
   * @throws {DomainError} `CURSOR_INVALID` when the token was not issued by this instance or belongs to a different tool or query; `CURSOR_EXPIRED` when it was idle too long or evicted
   */
  resolve(tool: string, query: string, token: string): T {
    const payload = this.codec.open("continuation", token);
    const id = payload?.i;
    if (typeof id !== "string")
      throw new DomainError("CURSOR_INVALID", "The continuation token was not issued by this server instance.", {
        recovery: "Repeat the query without a continuation token.",
      });
    const now = this.limits.now();
    this.expireIdle(now);
    const entry = this.entries.get(id);
    if (entry === undefined)
      throw new DomainError(
        "CURSOR_EXPIRED",
        "The continuation token has expired: it was idle too long or evicted to bound retained state.",
        { recovery: "Repeat the query without a continuation token." },
      );
    if (entry.tool !== tool || entry.query !== query)
      throw new DomainError(
        "CURSOR_INVALID",
        "The continuation token belongs to a different query. Repeat all other arguments unchanged.",
        { recovery: "Repeat the original query arguments with this token, or start a fresh query." },
      );
    // Refresh recency: re-insert so iteration order stays least recently used first.
    this.entries.delete(id);
    entry.lastUsedAt = now;
    this.entries.set(id, entry);
    return entry.state;
  }

  private expireIdle(now: number): void {
    for (const [id, entry] of this.entries) {
      if (now - entry.lastUsedAt < this.limits.idleMs) break;
      this.drop(id);
    }
  }

  private drop(id: string): void {
    const entry = this.entries.get(id);
    if (entry === undefined) return;
    this.entries.delete(id);
    this.retainedBytes -= entry.sizeBytes;
  }
}

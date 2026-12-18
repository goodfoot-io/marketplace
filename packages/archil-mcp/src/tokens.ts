/**
 * Opaque, authenticated tokens bound to one server instance.
 *
 * `TokenCodec` seals small payloads with an HMAC keyed by a per-instance
 * secret, so a token from another instance, another execution or a forged one
 * is rejected rather than interpreted. Output cursors use a compact binary
 * encoding; continuation tokens use the generic JSON encoding. `ContinuationStore`
 * keeps bounded server-side state for paginated queries and binds each token to
 * the exact query that produced it.
 *
 * @summary Authenticated opaque tokens and a bounded store for query continuations
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { DomainError } from "./errors.js";

const MAC_BYTES = 16;
/** A cursor naming only a position. */
const CURSOR_VERSION = 1;
/** A cursor naming a position and where a tail preview its caller has already seen begins. */
const CURSOR_VERSION_TAIL_SHOWN = 2;
const CURSOR_MAC_BYTES = 8;
const CURSOR_DOMAIN = Buffer.from("archil-mcp:cursor:v1\0", "utf8");
/** Version byte, 32-bit execution handle, up to two varints of eight bytes for safe integers, and the MAC. */
const CURSOR_MAX_BYTES = 1 + 4 + 8 + 8 + CURSOR_MAC_BYTES;

/** What an output cursor names. */
export interface CursorPayload {
  /** Positive 32-bit execution handle assigned by this server. */
  execution: number;
  /** Nonnegative transcript byte position the cursor points at. */
  position: number;
  /**
   * Where the tail preview begins that a result on the way to this cursor
   * already showed its caller; absent when none did.
   */
  tailShownFrom?: number;
}
const MAX_EXECUTION_HANDLE = 0xffff_ffff;
const BASE64URL = /^[A-Za-z0-9_-]+$/u;

export class TokenCodec {
  private readonly secret = randomBytes(32);

  seal(kind: string, payload: Record<string, string | number>): string {
    const body = Buffer.from(JSON.stringify({ k: kind, ...payload }), "utf8").toString("base64url");
    return `${body}.${this.mac(body)}`;
  }

  /**
   * Seal an output cursor: a compact binary payload and an 8-byte HMAC, encoded
   * as a single unpadded base64url string. The execution argument is the
   * server-internal handle, not the execution ID, so concurrent executions never
   * share a cursor.
   *
   * A cursor that carries `tailShownFrom` uses a second version byte and a
   * second varint, both covered by the MAC, so the mark cannot be added,
   * removed or moved without the cursor being rejected.
   *
   * @param execution - Positive 32-bit execution handle assigned by this server
   * @param position - Nonnegative transcript byte position the cursor points at
   * @param tailShownFrom - Where a tail preview the caller has seen begins; omit when none
   * @returns A short opaque cursor string
   * @throws {RangeError} When the execution handle or a position is outside its allowed range
   */
  sealCursor(execution: number, position: number, tailShownFrom?: number): string {
    if (!Number.isInteger(execution) || execution < 1 || execution > MAX_EXECUTION_HANDLE)
      throw new RangeError("Cursor execution handle is out of range.");
    if (!Number.isSafeInteger(position) || position < 0) throw new RangeError("Cursor position is out of range.");
    if (tailShownFrom !== undefined && (!Number.isSafeInteger(tailShownFrom) || tailShownFrom < 0))
      throw new RangeError("Cursor tail position is out of range.");
    const positionBytes = Buffer.concat([
      encodeVarint(position),
      ...(tailShownFrom === undefined ? [] : [encodeVarint(tailShownFrom)]),
    ]);
    const payload = Buffer.alloc(1 + 4 + positionBytes.length);
    payload[0] = tailShownFrom === undefined ? CURSOR_VERSION : CURSOR_VERSION_TAIL_SHOWN;
    payload.writeUInt32LE(execution, 1);
    positionBytes.copy(payload, 5);
    const mac = this.cursorMac(payload);
    return Buffer.concat([payload, mac]).toString("base64url");
  }

  /**
   * Open an output cursor this codec sealed.
   *
   * @param token - Opaque cursor string presented by the client
   * @returns The execution handle, transcript position and any tail mark, or undefined when the token is malformed, forged, from another instance or has a noncanonical encoding
   */
  openCursor(token: string): CursorPayload | undefined {
    if (!BASE64URL.test(token)) return undefined;
    const bytes = Buffer.from(token, "base64url");
    if (bytes.toString("base64url") !== token) return undefined;
    if (bytes.length < 1 + 4 + 1 + CURSOR_MAC_BYTES || bytes.length > CURSOR_MAX_BYTES) return undefined;
    const payload = bytes.subarray(0, bytes.length - CURSOR_MAC_BYTES);
    const mac = bytes.subarray(bytes.length - CURSOR_MAC_BYTES);
    if (!timingSafeEqual(mac, this.cursorMac(payload))) return undefined;
    const version = payload[0];
    if (version !== CURSOR_VERSION && version !== CURSOR_VERSION_TAIL_SHOWN) return undefined;
    const execution = payload.readUInt32LE(1);
    if (execution === 0) return undefined;
    const decoded = decodeVarint(payload, 5);
    if (decoded === undefined) return undefined;
    const mark = version === CURSOR_VERSION_TAIL_SHOWN ? decodeVarint(payload, decoded.end) : undefined;
    if (version === CURSOR_VERSION_TAIL_SHOWN && mark === undefined) return undefined;
    if ((mark?.end ?? decoded.end) !== payload.length) return undefined;
    // Reject noncanonical varints so each payload has one accepted encoding.
    const canonical = Buffer.concat([
      encodeVarint(decoded.value),
      ...(mark === undefined ? [] : [encodeVarint(mark.value)]),
    ]);
    if (!payload.subarray(5).equals(canonical)) return undefined;
    return mark === undefined
      ? { execution, position: decoded.value }
      : { execution, position: decoded.value, tailShownFrom: mark.value };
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

  private cursorMac(payload: Buffer): Buffer {
    return createHmac("sha256", this.secret)
      .update(CURSOR_DOMAIN)
      .update(payload)
      .digest()
      .subarray(0, CURSOR_MAC_BYTES);
  }
}

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  bytes.push(rest);
  return Buffer.from(bytes);
}

function decodeVarint(bytes: Buffer, start: number): { value: number; end: number } | undefined {
  let value = 0;
  let factor = 1;
  for (let index = start; index < bytes.length; index++) {
    const byte = bytes[index] ?? 0;
    value += (byte & 0x7f) * factor;
    if (!Number.isSafeInteger(value)) return undefined;
    if ((byte & 0x80) === 0) return { value, end: index + 1 };
    factor *= 128;
    if (factor > Number.MAX_SAFE_INTEGER) return undefined;
  }
  return undefined;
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
      throw new DomainError("CURSOR_INVALID", "The continuation token was not issued by this server instance.");
    const now = this.limits.now();
    this.expireIdle(now);
    const entry = this.entries.get(id);
    if (entry === undefined)
      throw new DomainError("CURSOR_EXPIRED", "The continuation token has expired.", {
        recovery: "Repeat the query without a continuation token.",
      });
    if (entry.tool !== tool || entry.query !== query)
      throw new DomainError("CURSOR_INVALID", "The continuation token belongs to a different query.", {
        recovery: "Repeat the original query arguments with this token.",
      });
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

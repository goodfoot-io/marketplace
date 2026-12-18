/**
 * Verifies the HMAC token codec's seal/open round trip and tamper rejection,
 * and the bounded continuation store's eviction and expiry behaviour.
 *
 * @summary Unit tests for the token codec and continuation store
 */

import { describe, expect, it } from "vitest";
import { DomainError } from "../src/errors.js";
import { ContinuationStore, TokenCodec } from "../src/tokens.js";

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof DomainError ? error.code : "OTHER";
  }
  return undefined;
}

describe("TokenCodec", () => {
  it("round-trips a payload for the same kind", () => {
    const codec = new TokenCodec();
    const token = codec.seal("cursor", { e: "exe-1", p: 42 });
    expect(codec.open("cursor", token)).toEqual({ k: "cursor", e: "exe-1", p: 42 });
  });

  it("rejects another kind, a tampered token and another instance's token", () => {
    const codec = new TokenCodec();
    const token = codec.seal("cursor", { e: "exe-1", p: 42 });
    expect(codec.open("continuation", token)).toBeUndefined();
    const [body, mac] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ k: "cursor", e: "exe-1", p: 0 })).toString("base64url");
    expect(codec.open("cursor", `${forged}.${mac}`)).toBeUndefined();
    expect(codec.open("cursor", `${body}.AAAA`)).toBeUndefined();
    expect(codec.open("cursor", "garbage")).toBeUndefined();
    expect(codec.open("cursor", ".x")).toBeUndefined();
    expect(new TokenCodec().open("cursor", token)).toBeUndefined();
  });
});

describe("cursor codec", () => {
  it("round-trips compact binary cursors and keeps them short", () => {
    const codec = new TokenCodec();
    const cursor = codec.sealCursor(7, 42);
    expect(codec.openCursor(cursor)).toEqual({ execution: 7, position: 42 });
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/u);
    expect(cursor.length).toBeLessThanOrEqual(24);
    expect(codec.sealCursor(0xffff_ffff, Number.MAX_SAFE_INTEGER).length).toBeLessThanOrEqual(30);
    expect(codec.openCursor(codec.sealCursor(0xffff_ffff, Number.MAX_SAFE_INTEGER))).toEqual({
      execution: 0xffff_ffff,
      position: Number.MAX_SAFE_INTEGER,
    });
  });

  it("rejects tampered, truncated, noncanonical, foreign and malformed cursors", () => {
    const codec = new TokenCodec();
    const cursor = codec.sealCursor(7, 42);
    const bytes = Buffer.from(cursor, "base64url");
    const flipped = Buffer.from(bytes);
    flipped[3] = (flipped[3] ?? 0) ^ 1;
    expect(codec.openCursor(flipped.toString("base64url"))).toBeUndefined();
    expect(codec.openCursor(cursor.slice(0, -1))).toBeUndefined();
    expect(codec.openCursor(`${cursor}A`)).toBeUndefined();
    expect(codec.openCursor(`${cursor}=`)).toBeUndefined();
    expect(codec.openCursor("forged.token")).toBeUndefined();
    expect(codec.openCursor("")).toBeUndefined();
    expect(new TokenCodec().openCursor(cursor)).toBeUndefined();
    expect(codec.openCursor(codec.seal("cursor", { e: "exe-1", p: 42 }))).toBeUndefined();
  });

  it("rejects out-of-range sealing and different execution handles", () => {
    const codec = new TokenCodec();
    expect(codec.openCursor(codec.sealCursor(7, 1))).toEqual({ execution: 7, position: 1 });
    expect(codec.openCursor(codec.sealCursor(8, 1))).toEqual({ execution: 8, position: 1 });
    expect(() => codec.sealCursor(0, 1)).toThrow(RangeError);
    expect(() => codec.sealCursor(7, -1)).toThrow(RangeError);
    expect(() => codec.sealCursor(7, 1.5)).toThrow(RangeError);
    expect(() => codec.sealCursor(7, 1, -1)).toThrow(RangeError);
  });

  it("carries a tail-shown mark under the MAC, so it cannot be added, stripped or moved", () => {
    const codec = new TokenCodec();
    const marked = codec.sealCursor(7, 42, 30_000);
    expect(codec.openCursor(marked)).toEqual({ execution: 7, position: 42, tailShownFrom: 30_000 });
    expect(codec.openCursor(codec.sealCursor(7, 42))).toEqual({ execution: 7, position: 42 });
    expect(codec.sealCursor(0xffff_ffff, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER).length).toBeLessThanOrEqual(
      42,
    );
    const bytes = Buffer.from(marked, "base64url");
    // Version 1 with the mark's bytes still attached, then the mark bytes dropped under version 2.
    const downgraded = Buffer.from(bytes);
    downgraded[0] = 1;
    expect(codec.openCursor(downgraded.toString("base64url"))).toBeUndefined();
    const stripped = Buffer.concat([bytes.subarray(0, 6), bytes.subarray(bytes.length - 8)]);
    expect(codec.openCursor(stripped.toString("base64url"))).toBeUndefined();
    const moved = Buffer.from(bytes);
    moved[7] = (moved[7] ?? 0) ^ 1;
    expect(codec.openCursor(moved.toString("base64url"))).toBeUndefined();
    expect(new TokenCodec().openCursor(marked)).toBeUndefined();
  });
});

describe("ContinuationStore", () => {
  it("binds state to tool and query", () => {
    const store = new ContinuationStore<number>(new TokenCodec(), 10);
    const token = store.issue("glob", "q1", 7);
    expect(store.resolve("glob", "q1", token)).toBe(7);
    expect(store.resolve("glob", "q1", token)).toBe(7);
    expect(errorCode(() => store.resolve("glob", "q2", token))).toBe("CURSOR_INVALID");
    expect(errorCode(() => store.resolve("list_files", "q1", token))).toBe("CURSOR_INVALID");
  });

  it("rejects foreign tokens and expires the oldest beyond capacity", () => {
    const codec = new TokenCodec();
    const store = new ContinuationStore<number>(codec, 2);
    const first = store.issue("t", "q", 1);
    store.issue("t", "q", 2);
    store.issue("t", "q", 3);
    expect(errorCode(() => store.resolve("t", "q", first))).toBe("CURSOR_EXPIRED");
    const foreign = new ContinuationStore<number>(new TokenCodec(), 2).issue("t", "q", 1);
    expect(errorCode(() => store.resolve("t", "q", foreign))).toBe("CURSOR_INVALID");
    expect(errorCode(() => store.resolve("t", "q", codec.seal("cursor", { i: "1" })))).toBe("CURSOR_INVALID");
  });
});

describe("ContinuationStore bounds", () => {
  it("expires tokens idle past the limit and refreshes a token on use", () => {
    let now = 0;
    const store = new ContinuationStore<string>(new TokenCodec(), {
      maxTokens: 10,
      maxBytes: 1 << 20,
      idleMs: 1000,
      now: () => now,
    });
    const used = store.issue("t", "q", "used");
    const idle = store.issue("t", "q", "idle");
    now = 600;
    expect(store.resolve("t", "q", used)).toBe("used");
    now = 1000;
    expect(errorCode(() => store.resolve("t", "q", idle))).toBe("CURSOR_EXPIRED");
    expect(store.resolve("t", "q", used)).toBe("used");
    now = 2000;
    expect(errorCode(() => store.resolve("t", "q", used))).toBe("CURSOR_EXPIRED");
    expect(store.usage).toEqual({ tokens: 0, bytes: 0 });
  });

  it("evicts the least recently used token beyond the byte bound", () => {
    const store = new ContinuationStore<string>(new TokenCodec(), {
      maxTokens: 10,
      maxBytes: 30,
      idleMs: Number.POSITIVE_INFINITY,
      sizeOf: (state) => state.length,
    });
    const first = store.issue("t", "q", "a".repeat(10));
    const second = store.issue("t", "q", "b".repeat(10));
    store.resolve("t", "q", first);
    store.issue("t", "q", "c".repeat(15));
    expect(errorCode(() => store.resolve("t", "q", second))).toBe("CURSOR_EXPIRED");
    expect(store.resolve("t", "q", first)).toBe("a".repeat(10));
    expect(store.usage).toEqual({ tokens: 2, bytes: 25 });
  });

  it("evicts the least recently used token beyond the token bound", () => {
    const store = new ContinuationStore<number>(new TokenCodec(), {
      maxTokens: 2,
      maxBytes: Number.POSITIVE_INFINITY,
      idleMs: Number.POSITIVE_INFINITY,
    });
    const first = store.issue("t", "q", 1);
    const second = store.issue("t", "q", 2);
    store.resolve("t", "q", first);
    store.issue("t", "q", 3);
    expect(errorCode(() => store.resolve("t", "q", second))).toBe("CURSOR_EXPIRED");
    expect(store.resolve("t", "q", first)).toBe(1);
  });
});

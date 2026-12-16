/**
 * Covers the per-execution transcript spool, including cursor reads, loss accounting and removal, and the UTF-8 boundary helper that avoids splitting a character.
 *
 * @summary Unit tests for the transcript spool and UTF-8 boundary handling
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { safeUtf8End, TranscriptSpool } from "../src/output/transcript.js";

const bytes = (text: string): Uint8Array => Buffer.from(text, "utf8");

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "archil-transcript-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("Transcript", () => {
  it("merges same-stream output and keeps arrival order across streams", () => {
    const spool = new TranscriptSpool(join(root, "spool"), 1 << 20);
    const transcript = spool.create("exe-1", 1 << 20);
    transcript.append("stdout", bytes("ab"));
    transcript.append("stdout", bytes("cd"));
    transcript.append("stderr", bytes("E"));
    transcript.append("stdout", bytes("f"));
    transcript.append("stdout", new Uint8Array(0));
    const page = transcript.read(0, 100, 100);
    expect(page.events).toEqual([
      { sequence: 0, offset: 0, stream: "stdout", data: "abcd" },
      { sequence: 1, offset: 4, stream: "stderr", data: "E" },
      { sequence: 2, offset: 5, stream: "stdout", data: "f" },
    ]);
    expect(page.bytes).toBe(6);
    expect(page.next).toBe(6);
    expect(transcript.latest).toBe(6);
    expect(spool.usedBytes).toBe(6);
  });

  it("pages by byte and event budgets without consuming", () => {
    const spool = new TranscriptSpool(join(root, "spool"), 1 << 20);
    const transcript = spool.create("exe-1", 1 << 20);
    transcript.append("stdout", bytes("0123456789"));
    transcript.append("stderr", bytes("abc"));
    const first = transcript.read(0, 4, 10);
    expect(first.events).toEqual([{ sequence: 0, offset: 0, stream: "stdout", data: "0123" }]);
    const second = transcript.read(first.next, 8, 10);
    expect(second.events.map((event) => event.data)).toEqual(["456789", "ab"]);
    expect(second.next).toBe(12);
    expect(transcript.read(0, 100, 1).events).toHaveLength(1);
    expect(transcript.read(0, 100, 10).bytes).toBe(13);
    expect(transcript.read(13, 100, 10)).toEqual({ events: [], bytes: 0, next: 13 });
  });

  it("never splits a UTF-8 character and holds an incomplete tail until closed", () => {
    const spool = new TranscriptSpool(join(root, "spool"), 1 << 20);
    const transcript = spool.create("exe-1", 1 << 20);
    const euro = bytes("€"); // 3 bytes
    transcript.append("stdout", bytes("a"));
    transcript.append("stdout", euro.subarray(0, 2));
    let page = transcript.read(0, 100, 10);
    expect(page.events.map((event) => event.data)).toEqual(["a"]);
    expect(page.next).toBe(1);
    transcript.append("stdout", euro.subarray(2));
    page = transcript.read(0, 2, 10);
    expect(page.events.map((event) => event.data)).toEqual(["a"]);
    page = transcript.read(0, 4, 10);
    expect(page.events.map((event) => event.data)).toEqual(["a€"]);
    expect(transcript.invalidUtf8Observed).toBe(false);

    const open = spool.create("exe-2", 1 << 20);
    open.append("stdout", euro.subarray(0, 1));
    expect(open.read(0, 100, 10).events).toEqual([]);
    open.close();
    const closed = open.read(0, 100, 10);
    expect(closed.events.map((event) => event.data)).toEqual(["�"]);
    expect(closed.next).toBe(1);
    expect(open.invalidUtf8Observed).toBe(true);
    expect(open.closed).toBe(true);
  });

  it("reports invalid UTF-8 with replacement text", () => {
    const spool = new TranscriptSpool(join(root, "spool"), 1 << 20);
    const transcript = spool.create("exe-1", 1 << 20);
    transcript.append("stdout", new Uint8Array([0x61, 0xff, 0x62]));
    expect(transcript.read(0, 100, 10).events[0]?.data).toBe("a�b");
    expect(transcript.invalidUtf8Observed).toBe(true);
  });

  it("records exact loss past the per-execution limit and keeps draining", () => {
    const spool = new TranscriptSpool(join(root, "spool"), 1 << 20);
    const transcript = spool.create("exe-1", 5);
    transcript.append("stdout", bytes("abc"));
    transcript.append("stdout", bytes("defg"));
    transcript.append("stderr", bytes("hi"));
    expect(transcript.latest).toBe(3);
    expect(transcript.loss).toEqual({ reason: "transcriptLimit", droppedBytes: 6, exact: true });
    expect(transcript.read(0, 100, 10).events.map((event) => event.data)).toEqual(["abc"]);
  });

  it("reclaims completed transcripts under global pressure, else records loss", () => {
    const spool = new TranscriptSpool(join(root, "spool"), 8);
    const old = spool.create("exe-old", 100);
    old.append("stdout", bytes("12345"));
    const current = spool.create("exe-new", 100);
    let reclaimed = 0;
    spool.setReclaimer(() => {
      if (reclaimed > 0) return false;
      reclaimed++;
      old.dispose("reclaimed");
      return true;
    });
    current.append("stdout", bytes("abcdef"));
    expect(reclaimed).toBe(1);
    expect(current.latest).toBe(6);
    expect(old.loss).toEqual({ reason: "reclaimed", droppedBytes: 5, exact: true });
    expect(old.earliest).toBe(5);
    expect(old.read(0, 100, 10)).toEqual({ events: [], bytes: 0, next: 5 });
    current.append("stdout", bytes("xyz"));
    expect(current.loss).toEqual({ reason: "globalLimit", droppedBytes: 3, exact: true });
    expect(spool.usedBytes).toBe(6);
  });

  it("dispose frees quota, removes the file and records later output as reclaimed", () => {
    const spool = new TranscriptSpool(join(root, "spool"), 1 << 20);
    const transcript = spool.create("exe-1", 100);
    transcript.append("stdout", bytes("abc"));
    const file = join(spool.directory, "exe-1.out");
    expect(existsSync(file)).toBe(true);
    transcript.dispose();
    transcript.dispose();
    expect(existsSync(file)).toBe(false);
    expect(spool.usedBytes).toBe(0);
    expect(transcript.retainedBytes).toBe(0);
    transcript.append("stdout", bytes("zz"));
    expect(transcript.loss).toEqual({ reason: "reclaimed", droppedBytes: 5, exact: true });
    spool.dispose();
    expect(existsSync(spool.directory)).toBe(false);
  });
});

describe("tailStart", () => {
  it.each([
    ["everything when it fits", "a\nb\n", 10, 0],
    ["the first line that begins inside the window", "aaaa\nbb\ncc\n", 7, 5],
    ["the window's start when a line begins there", "aaaa\nbb\ncc\n", 6, 5],
    ["the window's start when its only newline ends it", "aaaaaaa\n", 4, 4],
    ["a character boundary without a newline", "ééé", 3, 4],
  ])("starts at %s", (_name, text, maxBytes, expected) => {
    const spool = new TranscriptSpool(join(root, "spool"), 1 << 20);
    const transcript = spool.create("exe-tail", 1 << 20);
    transcript.append("stdout", bytes(text));
    expect(transcript.tailStart(maxBytes)).toBe(expected);
  });
});

describe("safeUtf8End", () => {
  it.each([
    [[0x61, 0x62], 2, 2],
    [[0x61, 0xe2, 0x82], 3, 1],
    [[0x61, 0xe2, 0x82, 0xac], 4, 4],
    [[0x61, 0xe2, 0x82, 0xac], 3, 1],
    [[0xf0, 0x9f, 0x98, 0x80], 2, 0],
    [[0xf0, 0x9f, 0x98, 0x80], 4, 4],
    [[0xc3, 0xa9], 1, 0],
    [[0x80, 0x80, 0x80, 0x80], 4, 4],
  ])("%j cut at %i ends at %i", (input, end, expected) => {
    expect(safeUtf8End(new Uint8Array(input), end)).toBe(expected);
  });
});

describe("Transcript marker removal", () => {
  it("removes an exact trailing marker and frees its spool bytes", () => {
    const spool = new TranscriptSpool(join(root, "spool"), 1 << 20);
    const transcript = spool.create("exe-marker", 1 << 20);
    transcript.append("stdout", bytes("visible\n"));
    transcript.append("stderr", bytes("__MARK__ failure\n"));
    transcript.close();
    expect(spool.usedBytes).toBe(Buffer.byteLength("visible\n__MARK__ failure\n"));
    expect(transcript.stripTrailingBytes(bytes("__MARK__ failure\n"))).toBe(true);
    expect(transcript.latest).toBe(Buffer.byteLength("visible\n"));
    expect(spool.usedBytes).toBe(Buffer.byteLength("visible\n"));
    expect(transcript.read(0, 100, 100).events).toEqual([
      { sequence: 0, offset: 0, stream: "stdout", data: "visible\n" },
    ]);
    expect(transcript.stripTrailingBytes(bytes("visible\n"))).toBe(true);
    expect(transcript.latest).toBe(0);
    expect(spool.usedBytes).toBe(0);
  });

  it("leaves the transcript unchanged when the bytes are not its suffix", () => {
    const spool = new TranscriptSpool(join(root, "spool"), 1 << 20);
    const transcript = spool.create("exe-marker2", 1 << 20);
    transcript.append("stdout", bytes("visible\nmarker\n"));
    expect(transcript.stripTrailingBytes(bytes("absent\n"))).toBe(false);
    expect(transcript.stripTrailingBytes(bytes("marker"))).toBe(false);
    expect(transcript.latest).toBe(Buffer.byteLength("visible\nmarker\n"));
    expect(spool.usedBytes).toBe(transcript.latest);
  });
});

describe("Transcript interleaved marker removal", () => {
  it("removes a marker that another stream's output followed", () => {
    const spool = new TranscriptSpool(join(root, "spool"), 1 << 20);
    const transcript = spool.create("exe-marker3", 1 << 20);
    transcript.append("stdout", bytes("before\n"));
    transcript.append("stderr", bytes("__MARK__ failure\n"));
    transcript.append("stdout", bytes("after\n"));
    expect(transcript.stripTrailingBytes(bytes("__MARK__ failure\n"))).toBe(false);
    expect(transcript.removeLastOccurrence(bytes("__MARK__ failure\n"))).toBe(true);
    expect(
      transcript
        .read(0, 100, 100)
        .events.map((event) => event.data)
        .join(""),
    ).toBe("before\nafter\n");
    expect(transcript.latest).toBe(Buffer.byteLength("before\nafter\n"));
    expect(spool.usedBytes).toBe(transcript.latest);
  });
});

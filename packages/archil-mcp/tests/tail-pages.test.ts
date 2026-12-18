/**
 * Checks the pure backward line pager behind `read_file` with `from: "end"`:
 * line boundaries, the line limit and byte budget, lossless cutting of a line
 * longer than the budget, strict decoding and windows that start mid-file.
 *
 * @summary Unit tests for tail pages over byte windows
 */

import { describe, expect, it } from "vitest";
import { DomainError } from "../src/errors.js";
import { type TailPageOptions, type TailWindow, tailPage } from "../src/tail-pages.js";

const SUBJECT = "/mnt/archil/logs/run.log";

function options(overrides: Partial<TailPageOptions> = {}): TailPageOptions {
  return { limit: 10, lineNumbers: false, budgetBytes: 1000, subject: SUBJECT, ...overrides };
}

/**
 * A window holding a whole file, ending at `end` bytes.
 *
 * @param text - File content
 * @param end - Where the window ends; the file's end by default
 * @returns The window from byte 0
 */
function whole(text: string | Buffer, end?: number): TailWindow {
  const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text, "utf8");
  return { bytes: bytes.subarray(0, end ?? bytes.byteLength), start: 0, firstLine: 1 };
}

describe("tailPage", () => {
  it("returns the last lines, with and without a final newline, keeping \\r", () => {
    expect(tailPage(whole("a\nb\nc\n"), options({ limit: 2 }))).toEqual({
      content: "b\nc\n",
      startByte: 2,
      endByte: 6,
      lines: 2,
      startLine: 2,
      cutLine: false,
    });
    expect(tailPage(whole("a\nb\nc"), options({ limit: 2 }))).toMatchObject({
      content: "b\nc",
      startByte: 2,
      endByte: 5,
      lines: 2,
      startLine: 2,
    });
    expect(tailPage(whole("a\r\nb\r\n"), options({ limit: 1 }))).toMatchObject({ content: "b\r\n", startLine: 2 });
    expect(tailPage(whole("a\n\nb\n"), options({ limit: 2 }))).toMatchObject({ content: "\nb\n", startLine: 2 });
    expect(tailPage(whole("a\nb\n"), options())).toMatchObject({ content: "a\nb\n", startByte: 0, lines: 2 });
  });

  it("numbers the lines when the window's line numbers are known, counting prefixes against the budget", () => {
    expect(tailPage(whole("a\nb\nc\n"), options({ limit: 2, lineNumbers: true }))).toMatchObject({
      content: "2\tb\n3\tc\n",
      startLine: 2,
    });
    // "3\tc\n" is 4 bytes; "2\tb\n" would make 8.
    expect(tailPage(whole("a\nb\nc\n"), options({ lineNumbers: true, budgetBytes: 7 }))).toMatchObject({
      content: "3\tc\n",
      lines: 1,
      startLine: 3,
    });
  });

  it("ends a page at the budget with fewer lines than the limit", () => {
    expect(tailPage(whole("aaaa\nbbbb\ncccc\n"), options({ budgetBytes: 10 }))).toEqual({
      content: "bbbb\ncccc\n",
      startByte: 5,
      endByte: 15,
      lines: 2,
      startLine: 2,
      cutLine: false,
    });
  });

  it("pages back from an earlier end", () => {
    expect(tailPage(whole("a\nb\nc\n", 4), options({ limit: 1 }))).toMatchObject({
      content: "b\n",
      startByte: 2,
      endByte: 4,
      startLine: 2,
    });
  });

  it("leaves line numbers unknown when the window starts mid-file, never starting a page at an unseen line start", () => {
    const window: TailWindow = { bytes: Buffer.from("xx\nb\nc\n"), start: 100, firstLine: null };
    // The window holds one byte more than the budget, so a line starting before it could never fit.
    expect(tailPage(window, options({ budgetBytes: 6 }))).toEqual({
      content: "b\nc\n",
      startByte: 103,
      endByte: 107,
      lines: 2,
      startLine: null,
      cutLine: false,
    });
    expect(tailPage(window, options({ limit: 1, budgetBytes: 6 }))).toMatchObject({ content: "c\n" });
    // A mid-file window no larger than the budget breaks that guarantee and is refused.
    expect(() => tailPage(window, options({ budgetBytes: 7 }))).toThrow(/budget/u);
  });

  it("cuts a line longer than the budget at a character boundary and continues losslessly", () => {
    const file = Buffer.from(`short\n${"é".repeat(30)}`, "utf8");
    const pages: string[] = [];
    let end = file.byteLength;
    let first = true;
    for (let guard = 0; guard < 20; guard++) {
      const page = tailPage(whole(file, end), options({ budgetBytes: 11 }));
      expect(Buffer.byteLength(page.content)).toBeLessThanOrEqual(11);
      if (first) {
        // 60 bytes of é: the last 11 would start inside a character, so the page holds 5 é.
        expect(page).toMatchObject({ content: "ééééé", startByte: 56, cutLine: true, startLine: 2, lines: 1 });
        first = false;
      }
      pages.unshift(page.content);
      if (page.startByte === 0) break;
      end = page.startByte;
    }
    expect(pages.join("")).toBe(file.toString("utf8"));
  });

  it("names the byte range of invalid UTF-8", () => {
    const caught = (() => {
      try {
        tailPage(whole(Buffer.from([0x61, 0x0a, 0xff, 0x0a])), options());
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe("INVALID_ENCODING");
    expect((caught as DomainError).message).toContain("bytes 2-3");
    expect((caught as DomainError).message).toContain(SUBJECT);
  });

  it("returns an empty page for an empty file", () => {
    expect(tailPage(whole(""), options())).toEqual({
      content: "",
      startByte: 0,
      endByte: 0,
      lines: 0,
      startLine: 1,
      cutLine: false,
    });
  });

  it("refuses a budget that cannot fit one character", () => {
    expect(() => tailPage(whole("abc\n"), options({ budgetBytes: 0 }))).toThrow(DomainError);
  });
});

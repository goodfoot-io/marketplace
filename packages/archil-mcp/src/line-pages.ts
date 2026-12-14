/**
 * Line pages for read_file: picks lines `[offset, offset + limit)` out of a
 * byte stream, stops at a character budget, and counts the file's lines.
 *
 * Lines end at `\n`; a `\r` before it stays part of the line, so the page is
 * the file's exact text. Lines are cut from the bytes before decoding (no
 * UTF-8 sequence contains the `\n` byte), and only the lines returned are
 * decoded, strictly. The budget is measured as the characters the content
 * adds to the JSON result, escapes included, so the serialized page stays
 * predictable whatever the text holds. A line that alone exceeds the budget
 * is returned cut, and is then the page's only line.
 *
 * @summary Byte-stream line pager with strict per-line UTF-8 decoding and a serialized-size budget
 */

import { DomainError } from "./errors.js";

export interface LinePageOptions {
  /** First line to return, from 1. */
  offset: number;
  /** Most lines to return. */
  limit: number;
  /** Prefix each line with its number and a tab. */
  lineNumbers: boolean;
  /** Most JSON-escaped characters the content may add to the result. */
  budgetChars: number;
  /** Path named in an encoding error. */
  subject: string;
}

export interface LinePage {
  content: string;
  startLine: number;
  /** Last line returned; `startLine - 1` when the page is empty. */
  endLine: number;
  /** Lines in the file, or null when the read stopped before its end. */
  totalLines: number | null;
  /** More lines follow `endLine`. */
  truncated: boolean;
  nextOffset: number | null;
  /** The line that was too long for the budget and was cut, or null. */
  cutLine: number | null;
}

type Phase = "before" | "collecting" | "restOfCutLine" | "after";

export class LinePager {
  private phase: Phase;
  /** Number of the line whose bytes arrive next. */
  private line = 1;
  /** Whether the line being received has any bytes yet. */
  private lineHasBytes = false;
  private readonly chunks: Uint8Array[] = [];
  private chunkBytes = 0;
  private readonly lines: string[] = [];
  private usedChars = 0;
  private cutLine: number | null = null;
  /** A byte after the page's last line has been seen. */
  private beyond = false;
  private received = 0;
  /** Bytes of one line that are enough to prove it exceeds the budget (a character is at most four bytes). */
  private readonly lineCap: number;

  constructor(private readonly options: LinePageOptions) {
    this.phase = options.offset <= 1 ? "collecting" : "before";
    this.lineCap = options.budgetChars * 4 + 4;
  }

  /**
   * Whether reading on can change the page.
   *
   * @returns True once the page is complete and it is known that more lines follow it
   */
  get settled(): boolean {
    return this.phase === "after" && this.beyond;
  }

  get bytesRead(): number {
    return this.received;
  }

  /**
   * Feed the next bytes of the file.
   *
   * @param chunk - Bytes following everything written before
   * @throws {DomainError} INVALID_ENCODING when a line of the page is not valid UTF-8
   */
  write(chunk: Uint8Array): void {
    this.received += chunk.byteLength;
    let start = 0;
    while (start < chunk.byteLength) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.byteLength : newline + 1;
      this.receive(chunk.subarray(start, end), newline !== -1);
      start = end;
    }
  }

  /**
   * Finish the page.
   *
   * @param complete - True when the whole file was written, false when the read stopped early
   * @returns The page and what is known about the rest of the file
   * @throws {DomainError} INVALID_ENCODING when the final line is not valid UTF-8
   */
  finish(complete: boolean): LinePage {
    if (complete && this.phase === "collecting" && this.lineHasBytes) this.closeLine();
    const startLine = this.options.offset;
    const endLine = startLine + this.lines.length - 1;
    const truncated = complete ? this.beyond : true;
    return {
      content: this.lines.join(""),
      startLine,
      endLine,
      totalLines: complete ? this.line - 1 + (this.lineHasBytes ? 1 : 0) : null,
      truncated,
      nextOffset: truncated ? endLine + 1 : null,
      cutLine: this.cutLine,
    };
  }

  private receive(part: Uint8Array, endsLine: boolean): void {
    if (part.byteLength > 0) this.lineHasBytes = true;
    if (this.phase === "after") {
      if (part.byteLength > 0) this.beyond = true;
    } else if (this.phase === "collecting") {
      this.collect(part);
      if (endsLine && this.phase === "collecting") this.closeLine();
    }
    if (endsLine) {
      this.line++;
      this.lineHasBytes = false;
      if (this.phase === "before" && this.line >= this.options.offset) this.phase = "collecting";
      else if (this.phase === "restOfCutLine") this.phase = "after";
    }
  }

  private collect(part: Uint8Array): void {
    this.chunks.push(part);
    this.chunkBytes += part.byteLength;
    if (this.chunkBytes <= this.lineCap) return;
    // Too long for the budget whatever it decodes to.
    if (this.lines.length > 0) {
      this.endPageBefore();
      return;
    }
    this.cutAndEnd(this.takeLine(), false);
  }

  /** Decode the line just completed and add it to the page, or end the page before it. */
  private closeLine(): void {
    const bytes = this.takeLine();
    const text = this.decode(bytes, true);
    const prefixed = this.prefix() + text;
    const cost = escapedLength(prefixed);
    if (this.usedChars + cost > this.options.budgetChars) {
      if (this.lines.length > 0) {
        this.endPageBefore();
        return;
      }
      this.cutAndEnd(bytes, true);
      return;
    }
    this.lines.push(prefixed);
    this.usedChars += cost;
    if (this.lines.length >= this.options.limit) this.phase = "after";
  }

  /** The line being received does not fit: the page ends before it, and it proves more lines follow. */
  private endPageBefore(): void {
    this.chunks.length = 0;
    this.chunkBytes = 0;
    this.phase = "after";
    this.beyond = true;
  }

  /**
   * Return the page's first line cut to the budget, ending the page.
   *
   * @param bytes - The line's bytes received so far
   * @param whole - True when `bytes` is the complete line, including its newline
   */
  private cutAndEnd(bytes: Uint8Array, whole: boolean): void {
    const text = this.decode(bytes, whole);
    const prefix = this.prefix();
    let used = escapedLength(prefix);
    let cut = "";
    for (const character of text) {
      const cost = escapedLength(character);
      if (used + cost > this.options.budgetChars) break;
      cut += character;
      used += cost;
    }
    this.lines.push(prefix + cut);
    this.usedChars = used;
    this.cutLine = this.line;
    this.phase = whole ? "after" : "restOfCutLine";
  }

  private takeLine(): Uint8Array {
    const bytes = Buffer.concat(this.chunks);
    this.chunks.length = 0;
    this.chunkBytes = 0;
    return bytes;
  }

  private prefix(): string {
    return this.options.lineNumbers ? `${this.line}\t` : "";
  }

  /**
   * Strictly decode one line; a byte-order mark is kept as text.
   *
   * @param bytes - Raw content of one line, up to and including its newline
   * @param whole - False when `bytes` may end inside a character, which is then dropped rather than refused
   * @returns The line as text, byte-order mark included
   * @throws {DomainError} INVALID_ENCODING when the bytes are not valid UTF-8
   */
  private decode(bytes: Uint8Array, whole: boolean): string {
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: !whole });
    } catch {
      throw new DomainError("INVALID_ENCODING", `Line ${this.line} of ${this.options.subject} is not valid UTF-8.`, {
        recovery: "Read the file with encoding base64, or inspect it with a shell command.",
      });
    }
  }
}

/**
 * Characters `text` adds inside a JSON string, escapes included.
 *
 * @param text - Text to measure
 * @returns Length of its JSON string form without the quotes
 */
export function escapedLength(text: string): number {
  return JSON.stringify(text).length - 2;
}

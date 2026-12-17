/**
 * Line pages for read_file: picks lines `[offset, offset + limit)` out of a
 * byte stream, starts within the first line at `lineCharOffset`, stops at a
 * plain-text byte budget, and counts the file's lines.
 *
 * Lines end at `\n`; a `\r` before it stays part of the line, so the page is
 * the file's exact text. Lines are cut from the bytes before decoding (no
 * UTF-8 sequence contains the `\n` byte), and only lines in the page are
 * decoded, strictly. The budget is measured in UTF-8 bytes of the rendered
 * plain-text content, so the model-visible result stays within its byte limit
 * whatever the text holds. A line longer than the budget is returned in
 * lossless segments:
 * the page ends with `cutLine` and `nextLineCharOffset`, and the next call resumes
 * at that character.
 *
 * @summary Byte-stream line pager with lossless character offsets and a plain-text size budget
 */

import { DomainError } from "./errors.js";
import { textBytes } from "./result-budget.js";

export interface LinePageOptions {
  /** First line to return, from 1. */
  offset: number;
  /** First character of `offset`'s line to return, from 0. */
  lineCharOffset: number;
  /** Most lines to return. */
  limit: number;
  /** Prefix each returned line or line segment with its number and a tab. */
  lineNumbers: boolean;
  /** Most UTF-8 bytes of rendered content the page may add. */
  budgetBytes: number;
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
  /** More output follows the returned page. */
  truncated: boolean;
  nextOffset: number | null;
  /** Character offset within `nextOffset`'s line to resume from, when a line was cut. */
  nextLineCharOffset: number | null;
  /** The line that did not fit and was cut, or null. */
  cutLine: number | null;
}

type Phase = "before" | "collecting" | "after" | "cut";

export class LinePager {
  private phase: Phase;
  /** Line whose bytes arrive next. */
  private line = 1;
  private decoder: TextDecoder | undefined;
  /** File characters of the current line skipped or returned so far. */
  private lineCharPos = 0;
  /** File characters of the first returned line still to skip. */
  private skipRemaining = 0;
  private prefixEmitted = false;
  private returnedLines = 0;
  private usedBytes = 0;
  /** Snapshot at the start of the current line so a line that does not fit can be dropped whole. */
  private lineStartReturnedLines = 0;
  private lineStartUsedBytes = 0;
  private lineStartContentLength = 0;
  private cutLine: number | null = null;
  private nextLineCharOffset: number | null = null;
  private content = "";
  private beyond = false;
  private cut = false;
  private bytesReceived = 0;
  private newlineCount = 0;
  private lastByteWasNewline = true;

  constructor(private readonly options: LinePageOptions) {
    this.phase = options.offset <= 1 ? "collecting" : "before";
    if (this.phase === "collecting") this.beginLine();
  }

  /**
   * Whether reading on can change the page.
   *
   * @returns True once the page is complete and it is known that more output follows
   */
  get settled(): boolean {
    return this.cut || (this.phase === "after" && this.beyond);
  }

  get bytesRead(): number {
    return this.bytesReceived;
  }

  /**
   * Feed the next bytes of the file.
   *
   * @param chunk - Bytes following everything written before
   * @throws {DomainError} INVALID_ENCODING when a returned line is not valid UTF-8
   */
  write(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.bytesReceived += chunk.byteLength;
    this.lastByteWasNewline = chunk[chunk.byteLength - 1] === 10;
    let start = 0;
    while (start < chunk.byteLength) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.byteLength : newline + 1;
      if (newline !== -1) this.newlineCount++;
      this.receive(chunk.subarray(start, end), newline !== -1);
      start = end;
    }
  }

  /**
   * Finish the page.
   *
   * @param complete - True when the whole file was written, false when the read stopped early
   * @returns The page and what is known about the rest of the file
   * @throws {DomainError} INVALID_ENCODING when a returned line is not valid UTF-8
   */
  finish(complete: boolean): LinePage {
    if (complete && this.phase === "collecting") {
      const tail = this.flushDecoder();
      this.consumeText(tail, false);
      if (this.phase === "collecting" && this.skipRemaining > 0)
        throw new DomainError(
          "INVALID_ARGUMENT",
          `lineCharOffset ${String(this.options.lineCharOffset)} is beyond line ${String(this.line)} of ${this.options.subject}.`,
          { recovery: "Pass a lineCharOffset within the line, or omit it." },
        );
    }
    const startLine = this.options.offset;
    const endLine = startLine + this.returnedLines - 1;
    const totalLines = complete
      ? this.newlineCount + (this.bytesReceived > 0 && !this.lastByteWasNewline ? 1 : 0)
      : null;
    let truncated: boolean;
    if (!complete) truncated = true;
    else if (this.cut) truncated = true;
    else if (totalLines !== null && endLine < totalLines) truncated = true;
    else truncated = false;
    const nextOffset = truncated ? (this.cutLine ?? endLine + 1) : null;
    return {
      content: this.content,
      startLine,
      endLine,
      totalLines,
      truncated,
      nextOffset,
      nextLineCharOffset: this.cutLine === null ? null : this.nextLineCharOffset,
      cutLine: this.cutLine,
    };
  }

  private beginLine(): void {
    this.decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    this.lineCharPos = 0;
    this.skipRemaining = this.line === this.options.offset ? this.options.lineCharOffset : 0;
    this.prefixEmitted = false;
    this.lineStartReturnedLines = this.returnedLines;
    this.lineStartUsedBytes = this.usedBytes;
    this.lineStartContentLength = this.content.length;
  }

  private receive(part: Uint8Array, endsLine: boolean): void {
    if (this.phase === "before") {
      if (endsLine) {
        this.line++;
        if (this.line === this.options.offset) {
          this.phase = "collecting";
          this.beginLine();
        }
      }
      return;
    }
    if (this.phase === "after") {
      if (part.byteLength > 0) this.beyond = true;
      return;
    }
    if (this.phase === "cut") return;
    const text = this.decode(part, endsLine);
    this.consumeText(text, endsLine);
    if (endsLine && this.phase === "collecting") this.consumeLineEnd(true);
  }

  private decode(part: Uint8Array, endsLine: boolean): string {
    const decoder = this.decoder;
    if (decoder === undefined) return "";
    try {
      return decoder.decode(part, { stream: !endsLine });
    } catch {
      throw this.encodingError();
    }
  }

  private flushDecoder(): string {
    const decoder = this.decoder;
    if (decoder === undefined) return "";
    try {
      return decoder.decode();
    } catch {
      throw this.encodingError();
    }
  }

  private encodingError(): DomainError {
    return new DomainError("INVALID_ENCODING", `Line ${this.line} of ${this.options.subject} is not valid UTF-8.`, {
      recovery: "Read the file with encoding base64, or inspect it with a shell command.",
    });
  }

  private consumeText(text: string, lineEnds: boolean): void {
    for (const character of text) {
      if (this.phase !== "collecting") break;
      if (this.skipRemaining > 0) {
        if (character === "\n")
          throw new DomainError(
            "INVALID_ARGUMENT",
            `lineCharOffset ${String(this.options.lineCharOffset)} is beyond line ${String(this.line)} of ${this.options.subject}.`,
            { recovery: "Pass a lineCharOffset within the line, or omit it." },
          );
        this.skipRemaining--;
        this.lineCharPos++;
        continue;
      }
      const prefix = this.prefixEmitted ? "" : this.options.lineNumbers ? `${this.line}\t` : "";
      const prefixCost = prefix === "" ? 0 : textBytes(prefix);
      const cost = textBytes(character);
      if (this.usedBytes + prefixCost + cost > this.options.budgetBytes) {
        if (this.lineStartReturnedLines > 0) {
          // The line does not fit after earlier lines: end the page before it
          // and let the next call start this line with a fresh budget.
          this.content = this.content.slice(0, this.lineStartContentLength);
          this.usedBytes = this.lineStartUsedBytes;
          this.returnedLines = this.lineStartReturnedLines;
          this.prefixEmitted = false;
          this.phase = "after";
          this.beyond = true;
          return;
        }
        this.cutAtCharacter();
        return;
      }
      if (!this.prefixEmitted) {
        this.content += prefix;
        this.usedBytes += prefixCost;
        this.prefixEmitted = true;
        this.returnedLines++;
      }
      this.content += character;
      this.usedBytes += cost;
      this.lineCharPos++;
      if (character === "\n") return;
    }
    if (lineEnds && this.phase === "collecting" && this.skipRemaining > 0)
      throw new DomainError(
        "INVALID_ARGUMENT",
        `lineCharOffset ${String(this.options.lineCharOffset)} is beyond line ${String(this.line)} of ${this.options.subject}.`,
        { recovery: "Pass a lineCharOffset within the line, or omit it." },
      );
  }

  private cutAtCharacter(): void {
    const startChar = this.line === this.options.offset ? this.options.lineCharOffset : 0;
    if (this.returnedLines === 0 && this.lineCharPos === startChar)
      throw new DomainError(
        "RESOURCE_UNAVAILABLE",
        `The result limit cannot fit one character of ${this.options.subject}.`,
        { recovery: "Raise resultBytes." },
      );
    this.cut = true;
    this.cutLine = this.line;
    this.nextLineCharOffset = this.lineCharPos;
    this.phase = "cut";
  }

  private consumeLineEnd(endedByNewline: boolean): void {
    if (!endedByNewline) return;
    this.line++;
    if (this.returnedLines >= this.options.limit) {
      this.phase = "after";
      return;
    }
    this.beginLine();
  }
}

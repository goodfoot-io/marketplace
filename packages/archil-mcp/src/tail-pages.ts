/**
 * Tail pages for `read_file` with `from: "end"`: picks the last whole lines
 * that end at a byte position, out of a window of bytes that ends there, and
 * stops at a line limit and a plain-text byte budget.
 *
 * Line semantics match the forward pager in `line-pages.ts`: lines end at
 * `\n`, a `\r` stays part of its line, and a final line without `\n` counts.
 * Lines are found in the bytes before decoding (no UTF-8 sequence contains
 * the `\n` byte), and only the returned bytes are decoded, strictly. When the
 * earliest line that ends in the window is longer than the budget on its own,
 * the page returns its trailing bytes from a character boundary and marks
 * the line cut; a page that ends before that start continues inside the same
 * line, so paging backwards is lossless.
 *
 * The function is pure. A window that starts mid-file must hold more bytes
 * than the budget: then a line that starts before the window can never fit
 * the page, so the page never needs earlier bytes.
 *
 * @summary Pure backward line paging over a byte window for read_file tail reads
 */

import { DomainError } from "./errors.js";
import { textBytes } from "./result-budget.js";

const NEWLINE = 0x0a;

/** Bytes `[start, start + bytes.byteLength)` of a file, ending where the page must end. */
export interface TailWindow {
  bytes: Uint8Array;
  /** Offset of `bytes[0]` within the file. */
  start: number;
  /** Number of the line that starts at `start` when it is known (always 1 when `start` is 0), else null. */
  firstLine: number | null;
}

export interface TailPageOptions {
  /** Most lines to return. */
  limit: number;
  /** Prefix each returned line with its number and a tab; only applies when line numbers are known. */
  lineNumbers: boolean;
  /** Most UTF-8 bytes of rendered content the page may hold. */
  budgetBytes: number;
  /** Path named in an encoding error. */
  subject: string;
}

export interface TailPage {
  content: string;
  /** File offset of the first returned byte. */
  startByte: number;
  /** File offset after the last returned byte (the window's end). */
  endByte: number;
  /** Lines (whole, or one cut line) the page returns. */
  lines: number;
  /** Number of the first returned line, or null when the window's line numbers are unknown. */
  startLine: number | null;
  /** The page starts inside a line whose earlier bytes precede `startByte`. */
  cutLine: boolean;
}

/**
 * The last lines of a window that fit the limit and the budget.
 *
 * @param window - Bytes that end where the page ends
 * @param options - Line limit, budget, numbering and the subject for errors
 * @returns The page and where it starts
 * @throws {DomainError} INVALID_ENCODING naming the byte range when the returned bytes are not valid UTF-8; RESOURCE_UNAVAILABLE when the budget cannot fit one character
 * @throws {Error} When a window that starts mid-file holds no more bytes than the budget, a caller defect
 */
export function tailPage(window: TailWindow, options: TailPageOptions): TailPage {
  const { bytes, start } = window;
  if (start > 0 && bytes.byteLength <= options.budgetBytes)
    throw new Error(
      `A tail window starting mid-file must hold more than the ${options.budgetBytes}-byte budget; it holds ${bytes.byteLength}.`,
    );
  const end = start + bytes.byteLength;
  const numbered = window.firstLine !== null;
  // Line number of the line starting at `end`; each accepted line moves it back by one.
  let nextLine = window.firstLine === null ? 0 : window.firstLine + countNewlines(bytes);
  const at = (position: number): number => bytes[position - start] ?? 0;
  const prefixBytes = (line: number): number => (options.lineNumbers && numbered ? textBytes(`${String(line)}\t`) : 0);

  /** Accepted lines, latest first: [first byte, byte after the last, line number]. */
  const accepted: [number, number, number][] = [];
  let used = 0;
  let lineEnd = end;
  while (accepted.length < options.limit && lineEnd > start) {
    // The byte before lineEnd ends the line when it is a newline; its start follows the newline before that.
    let index = lineEnd - 1 - (at(lineEnd - 1) === NEWLINE ? 1 : 0);
    while (index >= start && at(index) !== NEWLINE) index--;
    const known = index >= start || start === 0;
    const lineStart = index >= start ? index + 1 : start;
    // A line ended by a newline precedes the line that starts at lineEnd; an unterminated one is that line.
    const lineNumber = endsWithNewline(lineEnd) ? nextLine - 1 : nextLine;
    const cost = lineEnd - lineStart + prefixBytes(lineNumber);
    if (!known) {
      // The line begins before a mid-file window. The accepted lines and this one's bytes span the whole
      // window, which holds more than the budget, so it cannot fit whole: end before it, or cut it.
      if (accepted.length > 0) break;
      return cutPage(window, options, lineEnd, lineNumber);
    }
    if (used + cost > options.budgetBytes) {
      if (accepted.length > 0) break;
      return cutPage(window, options, lineEnd, lineNumber);
    }
    accepted.push([lineStart, lineEnd, lineNumber]);
    used += cost;
    nextLine = lineNumber;
    lineEnd = lineStart;
  }
  const lines = accepted.reverse();
  const content = lines
    .map(
      ([first, after, line]) =>
        `${options.lineNumbers && numbered ? `${String(line)}\t` : ""}${decode(window, first, after, options.subject)}`,
    )
    .join("");
  return {
    content,
    startByte: lineEnd,
    endByte: end,
    lines: lines.length,
    startLine: numbered ? (lines[0]?.[2] ?? nextLine) : null,
    cutLine: false,
  };

  function endsWithNewline(position: number): boolean {
    return position > start && at(position - 1) === NEWLINE;
  }
}

/**
 * A page holding only the end of the line that ends at `lineEnd`, which is
 * longer than the budget: its trailing bytes from a character boundary.
 *
 * @param window - File bytes ending where the page ends, holding the line's trailing part
 * @param options - Byte budget, whether to number lines, and the path named in errors
 * @param lineEnd - File offset after the cut line's last byte, where the page also ends
 * @param lineNumber - Number printed before the cut text; ignored when the window's numbers are unknown
 * @returns The line's trailing bytes from a character boundary, marked cut
 * @throws {DomainError} RESOURCE_UNAVAILABLE when the budget cannot fit one character
 */
function cutPage(window: TailWindow, options: TailPageOptions, lineEnd: number, lineNumber: number): TailPage {
  const numbered = window.firstLine !== null;
  const prefix = options.lineNumbers && numbered ? `${String(lineNumber)}\t` : "";
  let first = lineEnd - (options.budgetBytes - textBytes(prefix));
  // Never start inside a UTF-8 sequence: skip continuation bytes (10xxxxxx).
  while (first < lineEnd && ((window.bytes[first - window.start] ?? 0) & 0xc0) === 0x80) first++;
  if (options.budgetBytes - textBytes(prefix) <= 0 || first >= lineEnd)
    throw new DomainError("RESOURCE_UNAVAILABLE", `The result limit cannot fit one character of ${options.subject}.`, {
      recovery: "Raise resultBytes.",
    });
  return {
    content: `${prefix}${decode(window, first, lineEnd, options.subject)}`,
    startByte: first,
    endByte: lineEnd,
    lines: 1,
    startLine: numbered ? lineNumber : null,
    cutLine: true,
  };
}

/**
 * Decode file bytes `[first, after)` from the window, strictly.
 *
 * @param window - Window holding the bytes
 * @param first - File offset of the first byte
 * @param after - File offset after the last byte
 * @param subject - Path named in the error
 * @returns The text
 * @throws {DomainError} INVALID_ENCODING naming the byte range
 */
function decode(window: TailWindow, first: number, after: number, subject: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      window.bytes.subarray(first - window.start, after - window.start),
    );
  } catch {
    throw new DomainError(
      "INVALID_ENCODING",
      `${subject} is not valid UTF-8 text in bytes ${String(first)}-${String(after - 1)}.`,
      { recovery: "Read the file with encoding base64, or inspect it with a shell command." },
    );
  }
}

function countNewlines(bytes: Uint8Array): number {
  let count = 0;
  for (let index = bytes.indexOf(NEWLINE); index !== -1; index = bytes.indexOf(NEWLINE, index + 1)) count++;
  return count;
}

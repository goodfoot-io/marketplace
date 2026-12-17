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
 * The function is pure: the caller fetches the window and decides what to do
 * when it holds too few lines.
 *
 * @summary Pure backward line paging over a byte window for read_file tail reads
 */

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
  /**
   * The window ran out before the page reached `limit` lines or the budget:
   * its start is not a known line boundary and more bytes before it could
   * still fit. The caller should fetch an earlier, larger window.
   */
  needsEarlierBytes: boolean;
}

/**
 * The last lines of a window that fit the limit and the budget.
 *
 * @param window - Bytes that end where the page ends
 * @param options - Line limit, budget, numbering and the subject for errors
 * @returns The page and where it starts
 * @throws {DomainError} INVALID_ENCODING naming the byte range when the returned bytes are not valid UTF-8; RESOURCE_UNAVAILABLE when the budget cannot fit one character
 */
export function tailPage(window: TailWindow, options: TailPageOptions): TailPage {
  void window;
  void options;
  throw new Error("Not Implemented");
}

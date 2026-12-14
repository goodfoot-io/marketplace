/**
 * Exact-text edits for edit_file, applied in memory.
 *
 * Each edit replaces `oldText` in the text as the previous edits left it.
 * Matching is exact, code unit for code unit: no whitespace, line-ending or
 * Unicode normalization. A miss or an ambiguous match throws before anything
 * is written, with the nearest lines or the matching line numbers so the
 * caller can correct the edit. The changed regions are tracked through every
 * later edit, so the result can name the final line numbers that changed.
 *
 * @summary Apply ordered exact-match text replacements and report changed lines or a useful miss
 */

import { DomainError, sanitize } from "./errors.js";

export interface TextEdit {
  oldText: string;
  newText: string;
  replaceAll: boolean;
}

export interface EditOutcome {
  text: string;
  replacements: number;
  /** Changed line ranges `[first, last]` in the final text, 1-based, at most `MAX_CHANGED_RANGES`. */
  changedLines: [number, number][];
}

/** Changed line ranges reported per edit_file call. */
export const MAX_CHANGED_RANGES = 50;
/** Lines of context quoted when an edit finds no match. */
const NEAR_LINES = 8;
/** Characters of one quoted line. */
const NEAR_LINE_CHARS = 200;
/** Line numbers listed for an ambiguous match. */
const MAX_MATCH_LINES = 20;

interface Span {
  start: number;
  end: number;
}

/**
 * Apply `edits` to `text` in order, all or nothing.
 *
 * @param text - Current file text
 * @param edits - Replacements, each matched against the text the previous ones produced
 * @param subject - Path named in error messages
 * @returns The new text, the number of replacements and the changed line ranges
 * @throws {DomainError} EDIT_NO_MATCH when an oldText is absent; EDIT_AMBIGUOUS when it occurs more than once without replaceAll
 */
export function applyEdits(text: string, edits: readonly TextEdit[], subject: string): EditOutcome {
  let current = text;
  let spans: Span[] = [];
  let replacements = 0;
  for (const [index, edit] of edits.entries()) {
    const positions = occurrences(current, edit.oldText);
    if (positions.length === 0) throw noMatch(current, edit.oldText, index, subject);
    if (positions.length > 1 && !edit.replaceAll) throw ambiguous(current, positions, index, subject);
    const oldLength = edit.oldText.length;
    const delta = edit.newText.length - oldLength;
    const map = (offset: number, side: "start" | "end"): number => {
      // Occurrences are sorted and disjoint, so those wholly before `offset` form a prefix.
      let low = 0;
      let high = positions.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if ((positions[middle] ?? 0) + oldLength <= offset) low = middle + 1;
        else high = middle;
      }
      const next = positions[low];
      if (next !== undefined && offset > next) {
        // Inside a replaced region: widen to the whole replacement.
        const replaced = next + low * delta;
        return side === "start" ? replaced : replaced + edit.newText.length;
      }
      return offset + low * delta;
    };
    const moved = spans.map((span) => ({ start: map(span.start, "start"), end: map(span.end, "end") }));
    const added = positions.map((position, order) => {
      const start = position + order * delta;
      return { start, end: start + edit.newText.length };
    });
    spans = mergeSpans([...moved, ...added]);
    let rebuilt = "";
    let from = 0;
    for (const position of positions) {
      rebuilt += current.slice(from, position) + edit.newText;
      from = position + oldLength;
    }
    current = rebuilt + current.slice(from);
    replacements += positions.length;
  }
  return { text: current, replacements, changedLines: lineRanges(current, spans).slice(0, MAX_CHANGED_RANGES) };
}

/**
 * Start offsets of the non-overlapping occurrences of `needle`, left to right.
 *
 * @param haystack - Text searched
 * @param needle - Nonempty text to find
 * @returns Offsets in ascending order
 */
function occurrences(haystack: string, needle: string): number[] {
  const found: number[] = [];
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return found;
    found.push(at);
    from = at + needle.length;
  }
}

function mergeSpans(spans: Span[]): Span[] {
  const sorted = [...spans].sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: Span[] = [];
  for (const span of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  return merged;
}

/**
 * The 1-based line ranges covered by `spans`, merged where they touch.
 *
 * @param text - Final text
 * @param spans - Changed regions as code-unit offsets into `text`
 * @returns Inclusive `[first, last]` line ranges in ascending order
 */
function lineRanges(text: string, spans: readonly Span[]): [number, number][] {
  const starts = [0];
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) starts.push(index + 1);
  const lineAt = (offset: number): number => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if ((starts[middle] ?? 0) <= offset) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
  const ranges: [number, number][] = [];
  for (const span of spans) {
    const first = lineAt(span.start);
    const last = lineAt(Math.max(span.start, span.end - 1));
    const previous = ranges.at(-1);
    if (previous !== undefined && first <= previous[1] + 1) previous[1] = Math.max(previous[1], last);
    else ranges.push([first, last]);
  }
  return ranges;
}

function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let index = text.indexOf("\n"); index !== -1 && index < offset; index = text.indexOf("\n", index + 1)) line++;
  return line;
}

function ambiguous(text: string, positions: readonly number[], index: number, subject: string): DomainError {
  const lines = [...new Set(positions.slice(0, 10 * MAX_MATCH_LINES).map((position) => lineOf(text, position)))];
  return new DomainError(
    "EDIT_AMBIGUOUS",
    `edits[${index}].oldText occurs ${positions.length} times in ${subject}, at lines ${lines
      .slice(0, MAX_MATCH_LINES)
      .join(
        ", ",
      )}${lines.length > MAX_MATCH_LINES || positions.length > 10 * MAX_MATCH_LINES ? " and more" : ""}. Nothing was written.`,
    { context: { editIndex: index, matchCount: positions.length, matchLines: lines.slice(0, MAX_MATCH_LINES) } },
  );
}

/**
 * The error for an oldText that is absent: the file lines nearest its first
 * line, compared without whitespace, and a hint when only whitespace or line
 * endings differ.
 *
 * @param text - Text the edit was matched against
 * @param oldText - The text that was not found
 * @param index - Position of the edit in the request
 * @param subject - Path named in the message
 * @returns EDIT_NO_MATCH carrying `editIndex` and `nearestLines` (numbered lines, or null when nothing is close)
 */
function noMatch(text: string, oldText: string, index: number, subject: string): DomainError {
  const lines = text.split("\n");
  const wanted = oldText.split("\n").find((line) => line.trim().length > 0) ?? "";
  const target = squeeze(wanted);
  let best = -1;
  let bestScore = 0;
  let exact = false;
  if (target.length > 0) {
    for (const [number, line] of lines.entries()) {
      const candidate = squeeze(line);
      if (candidate === target) {
        best = number;
        exact = true;
        break;
      }
      const score = commonPrefix(candidate, target);
      if (score > bestScore) {
        best = number;
        bestScore = score;
      }
    }
  }
  const close = exact || bestScore >= Math.min(8, target.length);
  const hints: string[] = [];
  if (exact) hints.push(`Line ${best + 1} matches its first nonblank line except for whitespace.`);
  if (text.includes("\r\n") && oldText.includes("\n") && !oldText.includes("\r\n"))
    hints.push("The file uses CRLF line endings: oldText needs \\r before each \\n.");
  let nearestLines: string | null = null;
  if (close && best >= 0) {
    const first = Math.max(0, best - 1);
    const count = Math.min(NEAR_LINES, oldText.split("\n").length + 2);
    nearestLines = sanitize(
      lines
        .slice(first, first + count)
        .map((line, offset) => `${first + offset + 1}\t${clip(line.replace(/\r$/u, ""))}`)
        .join("\n"),
    );
  }
  return new DomainError(
    "EDIT_NO_MATCH",
    `edits[${index}].oldText was not found in ${subject}${
      index > 0 ? " as the earlier edits left it" : ""
    }. Nothing was written.${hints.length > 0 ? ` ${hints.join(" ")}` : ""}${
      nearestLines === null ? " No line resembles its first line." : ""
    }`,
    { context: { editIndex: index, nearestLines } },
  );
}

function squeeze(line: string): string {
  return line.replace(/\s+/gu, "");
}

function commonPrefix(left: string, right: string): number {
  const length = Math.min(left.length, right.length);
  let index = 0;
  while (index < length && left.charCodeAt(index) === right.charCodeAt(index)) index++;
  return index;
}

function clip(line: string): string {
  return line.length > NEAR_LINE_CHARS ? `${line.slice(0, NEAR_LINE_CHARS)}…` : line;
}

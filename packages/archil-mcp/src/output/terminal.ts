/**
 * Terminal output as a model should read it.
 *
 * A pseudo-terminal carries colour and cursor escape sequences, and progress
 * displays redraw a line by returning the cursor with a carriage return. Read
 * raw, that output is mostly noise. This module replays it through a small
 * line model: ANSI CSI, OSC and other escape sequences are removed, and each
 * line is reduced to the text it finally shows. Only movement within a line is
 * modelled (carriage return, backspace, horizontal cursor moves and line
 * erasure); sequences that move between lines or style text are dropped.
 *
 * The transcript keeps the raw bytes; this is applied to a page as it is
 * returned, never to what is stored.
 *
 * @summary Strip escape sequences and collapse carriage-return redraws in terminal output
 */

/** The cleaned text of one page and the incomplete escape sequence left out at its end. */
export interface CleanedTerminalText {
  text: string;
  /**
   * UTF-16 length of an incomplete escape sequence at the end of the input
   * that was left out so a later page can read it whole; 0 when none was.
   */
  heldBack: number;
}

const ESC = 0x1b;
const CSI_C1 = 0x9b;
/** Longest incomplete sequence, in UTF-16 units, held back for the next page; a longer one is dropped instead. */
export const MAX_HELD_BACK = 4096;
/**
 * Columns of the pseudo-terminal Archil allocates (80×24). A cursor move names
 * any column it likes and the line is padded out to wherever the next
 * character lands, so moves stop at the last column, as they do on a real
 * terminal: one short sequence can then add at most this many spaces to a
 * line, whatever its parameter. Printed characters are never cut off: a
 * terminal wraps a long line on screen, and the line is kept whole here, so
 * the text grows only with the input.
 */
export const TERMINAL_COLUMNS = 80;
/** Largest numeric parameter read from a sequence; longer digit strings, which would parse as Infinity, mean the same. */
const MAX_PARAMETER = 65_535;

/**
 * Clean terminal output for reading.
 *
 * @param input - Decoded terminal output, as received
 * @param complete - True when no more output follows this text, so an incomplete trailing escape sequence is dropped rather than held back
 * @returns The cleaned text, with lines ending in "\n", and the length of any trailing sequence held back
 */
export function cleanTerminalText(input: string, complete: boolean): CleanedTerminalText {
  const lines: string[] = [];
  let line: string[] = [];
  let cursor = 0;
  const put = (character: string): void => {
    // Only a cursor move can leave the cursor past the end of the line, and moves stop at the last column.
    while (line.length < cursor) line.push(" ");
    line[cursor] = character;
    cursor++;
  };
  let index = 0;
  while (index < input.length) {
    const code = input.charCodeAt(index);
    if (code === ESC || code === CSI_C1) {
      const sequence = escapeSequence(input, index);
      if (sequence === null) {
        // The sequence continues past this text.
        const held = input.length - index;
        if (!complete && held <= MAX_HELD_BACK) return { text: finish(lines, line), heldBack: held };
        break;
      }
      if (sequence.csi !== null) {
        const { final, parameter } = sequence.csi;
        if (final === "K") {
          if (parameter === 0) line.length = Math.min(line.length, cursor);
          else if (parameter === 1)
            for (let column = 0; column < Math.min(cursor + 1, line.length); column++) line[column] = " ";
          else if (parameter === 2) line = [];
        } else if (final === "G") cursor = Math.min(TERMINAL_COLUMNS, Math.max(1, parameter)) - 1;
        // A move right never passes the last column, and never moves left from past it.
        else if (final === "C")
          cursor = Math.max(cursor, Math.min(TERMINAL_COLUMNS - 1, cursor + Math.max(1, parameter)));
        else if (final === "D") cursor = Math.max(0, cursor - Math.max(1, parameter));
      }
      index = sequence.end;
      continue;
    }
    if (code === 0x0a) {
      lines.push(`${line.join("")}\n`);
      line = [];
      cursor = 0;
    } else if (code === 0x0d) cursor = 0;
    else if (code === 0x08) cursor = Math.max(0, cursor - 1);
    else if (code === 0x09) put("\t");
    else if (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code < 0xa0)) {
      const point = input.codePointAt(index) ?? code;
      const character = String.fromCodePoint(point);
      put(character);
      index += character.length;
      continue;
    }
    // Other C0 and C1 control characters, such as the bell, have no visible effect.
    index++;
  }
  return { text: finish(lines, line), heldBack: 0 };
}

function finish(lines: string[], line: string[]): string {
  return lines.join("") + line.join("");
}

function isIntermediate(code: number): boolean {
  return code >= 0x20 && code <= 0x2f;
}

interface Sequence {
  /** Index just past the sequence. */
  end: number;
  /** The final byte and first numeric parameter of a CSI sequence; null for any other sequence. */
  csi: { final: string; parameter: number } | null;
}

/**
 * Measure the escape sequence that starts at `start`.
 *
 * @param input - Text holding the sequence
 * @param start - Index of the ESC or C1 CSI character
 * @returns The sequence's end and CSI details, or null when the text ends before the sequence does
 */
function escapeSequence(input: string, start: number): Sequence | null {
  let index = start + 1;
  if (input.charCodeAt(start) !== CSI_C1) {
    if (index >= input.length) return null;
    const kind = input[index];
    index++;
    if (kind === "]" || kind === "P" || kind === "X" || kind === "^" || kind === "_") {
      // OSC, DCS, SOS, PM and APC strings end with BEL (OSC only) or ESC \.
      for (; index < input.length; index++) {
        const code = input.charCodeAt(index);
        if (code === 0x07 && kind === "]") return { end: index + 1, csi: null };
        if (code === ESC) {
          if (index + 1 >= input.length) return null;
          if (input[index + 1] === "\\") return { end: index + 2, csi: null };
        }
      }
      return null;
    }
    if (kind !== "[") {
      if (!isIntermediate(kind?.charCodeAt(0) ?? 0)) return { end: index, csi: null };
      // Intermediate bytes (such as the "(" of a character-set designation) precede one final byte.
      while (index < input.length && isIntermediate(input.charCodeAt(index))) index++;
      if (index >= input.length) return null;
      return { end: index + 1, csi: null };
    }
  }
  const parametersStart = index;
  while (index < input.length && input.charCodeAt(index) >= 0x30 && input.charCodeAt(index) <= 0x3f) index++;
  const parameters = input.slice(parametersStart, index);
  while (index < input.length && isIntermediate(input.charCodeAt(index))) index++;
  if (index >= input.length) return null;
  const finalCode = input.charCodeAt(index);
  // A malformed sequence ends where its syntax breaks; the offending character is kept as text.
  if (finalCode < 0x40 || finalCode > 0x7e) return { end: index, csi: null };
  const first = /^\d+/u.exec(parameters)?.[0];
  return {
    end: index + 1,
    csi: {
      final: input[index] ?? "",
      parameter: first === undefined ? 0 : first.length > 5 ? MAX_PARAMETER : Math.min(Number(first), MAX_PARAMETER),
    },
  };
}

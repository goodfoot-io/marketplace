/**
 * Covers the cleanup of terminal output for reading: escape sequences removed,
 * carriage-return and erase redraws collapsed to each line's final state, and
 * an incomplete trailing sequence held back or dropped.
 *
 * @summary Unit tests for terminal output cleanup
 */

import { describe, expect, it } from "vitest";
import { cleanTerminalText, TERMINAL_COLUMNS } from "../src/output/terminal.js";

const clean = (text: string): string => cleanTerminalText(text, true).text;

describe("cleanTerminalText", () => {
  it.each([
    ["colour", "\u001b[1;31mred\u001b[0m plain\r\n", "red plain\n"],
    ["a progress line", "10%\r20%\r100%\r\n", "100%\n"],
    ["a redraw that erases the rest of the line", "downloading 99%\r\u001b[Kdone\r\n", "done\n"],
    ["a whole-line erase", "old text\r\u001b[2Knew\n", "new\n"],
    ["overwriting without erasing, as a terminal shows it", "abcdef\rXY\n", "XYcdef\n"],
    ["backspace", "ab\bc\n", "ac\n"],
    ["a column move", "abc\u001b[1Gz\u001b[3Cq\n", "zbc q\n"],
    ["an OSC title ended by BEL", "\u001b]0;title\u0007text\n", "text\n"],
    ["an OSC hyperlink ended by ST", "\u001b]8;;https://x\u001b\\link\u001b]8;;\u001b\\\n", "link\n"],
    ["a character-set designation and keypad mode", "\u001b(Ba\u001b=b\u001b>\n", "ab\n"],
    ["the bell and other controls", "a\u0007b\u0000c\n", "abc\n"],
    ["tabs and wide characters", "a\tb 😀 é\n", "a\tb 😀 é\n"],
    ["a C1 CSI", "\u009b32mgreen\n", "green\n"],
    ["an unterminated final line", "prompt> ", "prompt> "],
  ])("handles %s", (_name, input, expected) => {
    expect(clean(input)).toBe(expected);
  });

  it("holds back an escape sequence cut off at the end of incomplete output", () => {
    expect(cleanTerminalText("abc\u001b[3", false)).toEqual({ text: "abc", heldBack: 3 });
    expect(cleanTerminalText("abc\u001b", false)).toEqual({ text: "abc", heldBack: 1 });
    expect(cleanTerminalText("abc\u001b]0;tit", false)).toEqual({ text: "abc", heldBack: 7 });
  });

  it("drops an incomplete sequence when no more output follows", () => {
    expect(cleanTerminalText("abc\u001b[3", true)).toEqual({ text: "abc", heldBack: 0 });
  });

  it("drops rather than holds an incomplete sequence longer than 4,096 characters", () => {
    const long = `abc\u001b]0;${"x".repeat(5000)}`;
    expect(cleanTerminalText(long, false)).toEqual({ text: "abc", heldBack: 0 });
  });

  it("stops cursor moves at the terminal's last column, whatever the parameter", () => {
    const huge = "9".repeat(400);
    for (const move of ["\u001b[999999999C", "\u001b[999999999G", `\u001b[${huge}C`, `\u001b[${huge}G`]) {
      const before = performance.now();
      const cleaned = clean(`a${move}b\n`);
      expect(cleaned).toBe(`a${" ".repeat(TERMINAL_COLUMNS - 2)}b\n`);
      expect(performance.now() - before).toBeLessThan(200);
    }
    // Repeated moves cannot add up past the last column either.
    expect(clean(`${"\u001b[4000C".repeat(50)}x\n`)).toBe(`${" ".repeat(TERMINAL_COLUMNS - 1)}x\n`);
    // A whole page of moves cleans to at most a small multiple of its raw size.
    const page = "\n\u001b[999999999Cx".repeat(4096);
    expect(clean(page).length).toBeLessThanOrEqual(page.length * 6);
  });

  it("keeps a printed line longer than the terminal whole", () => {
    const long = "x".repeat(10_000);
    expect(clean(`${long}\r\n`)).toBe(`${long}\n`);
  });
});

/**
 * Checks glob compilation and brace expansion against the path policy,
 * including the pattern byte and alternative limits.
 *
 * @summary Unit tests for glob compilation and brace expansion
 */

import { describe, expect, it } from "vitest";
import { DomainError } from "../src/errors.js";
import { compileGlob, expandBraces } from "../src/glob.js";

const limits = { patternBytes: 4096, alternatives: 256 };

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof DomainError ? error.code : "OTHER";
  }
  return undefined;
}

function matches(pattern: string, path: string): boolean {
  return compileGlob(pattern, limits).matches(path);
}

describe("compileGlob", () => {
  it.each([
    ["*.ts", "a.ts", true],
    ["*.ts", "src/a.ts", false],
    ["*.ts", ".hidden.ts", true],
    ["**/*.ts", "a.ts", true],
    ["**/*.ts", "src/deep/a.ts", true],
    ["**/*.ts", "src/a.tsx", false],
    ["src/**", "src/a/b", true],
    ["src/**", "src", false],
    ["src/**/x", "src/x", true],
    ["src/**/x", "src/a/b/x", true],
    ["**", ".git/config", true],
    ["?.txt", "a.txt", true],
    ["?.txt", "ab.txt", false],
    ["?", "/", false],
    ["[a-c].txt", "b.txt", true],
    ["[a-c].txt", "d.txt", false],
    ["[!a-c].txt", "d.txt", true],
    ["[^a-c].txt", "a.txt", false],
    ["[]].txt", "].txt", true],
    ["[a-]x", "-x", true],
    ["file\\*.txt", "file*.txt", true],
    ["file\\*.txt", "fileX.txt", false],
    ["*.{ts,tsx}", "a.tsx", true],
    ["*.{ts,tsx}", "a.js", false],
    ["{src,lib}/{a,b{1,2}}.js", "lib/b2.js", true],
    ["{1..3}.txt", "{1..3}.txt", true],
    ["{1..3}.txt", "1.txt", false],
    ["a.(b)+$^|.txt", "a.(b)+$^|.txt", true],
    ["./a/./b", "a/b", true],
  ])("%j matches %j: %s", (pattern, path, expected) => {
    expect(matches(pattern, path)).toBe(expected);
  });

  it("does not let wildcards or classes cross a separator", () => {
    expect(matches("a*b", "a/b")).toBe(false);
    expect(matches("a[!x]b", "a/b")).toBe(false);
  });

  it.each([
    ["!*.ts"],
    ["*(a)"],
    ["@(a|b)"],
    ["+(a)"],
    ["!(a)"],
    ["?(a)"],
    ["[abc"],
    ["a]"],
    ["[]"],
    ["[[:alpha:]]"],
    ["a**b"],
    ["trailing\\"],
    ["[z-a]"],
  ])("rejects %j as INVALID_PATTERN", (pattern) => {
    expect(errorCode(() => compileGlob(pattern, limits))).toBe("INVALID_PATTERN");
  });

  it("rejects a pattern with no path", () => {
    expect(errorCode(() => compileGlob("./", limits))).toBe("INVALID_PATTERN");
  });

  it("rejects climbing with '..' as UNSUPPORTED_PATH", () => {
    expect(errorCode(() => compileGlob("../*.ts", limits))).toBe("UNSUPPORTED_PATH");
    expect(errorCode(() => compileGlob("a/../../x", limits))).toBe("UNSUPPORTED_PATH");
  });

  it("caps pattern size in UTF-8 bytes", () => {
    expect(errorCode(() => compileGlob("é".repeat(2049), limits))).toBe("INVALID_PATTERN");
    expect(errorCode(() => compileGlob("a".repeat(4096), limits))).toBeUndefined();
  });

  it("caps brace alternatives", () => {
    const sixteen = `{${Array.from({ length: 16 }, (_, index) => `a${index}`).join(",")}}`;
    expect(expandBraces(`${sixteen}${sixteen}`, 256)).toHaveLength(256);
    expect(errorCode(() => compileGlob(`${sixteen}${sixteen}{x,y}`, limits))).toBe("INVALID_PATTERN");
  });

  it.each([
    ["src/lib/*.ts", "src/lib/"],
    ["src/lib/a.ts", "src/lib/"],
    ["a.ts", ""],
    ["**/*.ts", ""],
    ["src/**/x.ts", "src/"],
    ["{src,lib}/*.ts", ""],
    ["src/{a,b}/*.ts", "src/"],
    ["src/{a/x,a/y}/*.ts", "src/a/"],
    ["s*c/x.ts", ""],
  ])("computes the literal prefix of %j", (pattern, prefix) => {
    expect(compileGlob(pattern, limits).literalPrefix).toBe(prefix);
  });
});

describe("glob matching cost", () => {
  const limits = { patternBytes: 4096, alternatives: 64 };

  it.each([
    [`${"*a".repeat(12)}*b`, "a".repeat(60), false],
    ["*-*-*-*-*-*-*-*.min.js", "a-".repeat(40), false],
    [`${"**/".repeat(8)}x`, `${"d/".repeat(40)}y`, false],
    [`${"**/".repeat(8)}x`, `${"d/".repeat(40)}x`, true],
    ["*a*b*c", "xxaxxbxxabc", true],
  ])("matches %j against a long key without backtracking blow-up", (pattern, key, expected) => {
    const compiled = compileGlob(pattern, limits);
    const before = performance.now();
    expect(compiled.matches(key)).toBe(expected);
    expect(performance.now() - before).toBeLessThan(200);
  });

  it("treats a character outside the basic plane as one character", () => {
    expect(compileGlob("?.txt", limits).matches("😀.txt")).toBe(true);
    expect(compileGlob("[😀-😂].txt", limits).matches("😁.txt")).toBe(true);
    expect(compileGlob("\\😀*.txt", limits).matches("😀a.txt")).toBe(true);
  });

  it("rejects a pattern that ends with a slash", () => {
    expect(() => compileGlob("**/*.txt/", limits)).toThrow(DomainError);
    expect(() => compileGlob("src/", limits)).toThrow("asks for directories");
  });
});

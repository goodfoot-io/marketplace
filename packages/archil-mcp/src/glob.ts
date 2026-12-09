/**
 * Glob compilation for the native `glob` tool (docs/results.md, Paths and patterns).
 *
 * Supported: `*`, `**` (whole segment), `?`, character classes with ranges and
 * `!`/`^` negation, backslash escapes, and brace alternatives (nestable, at
 * most `limits.alternatives` after expansion; no numeric sequences). Hidden
 * entries match like any other. Leading negation and extglob are rejected. No
 * shell or regular expression supplied by the caller is ever evaluated: the
 * pattern is translated into an anchored, escaped expression here.
 *
 * @summary Compile native glob patterns into anchored matchers with a literal key prefix
 */

import { DomainError } from "./errors.js";

export interface CompiledGlob {
  /** Root-relative pattern after absolute-pattern conversion, for query binding. */
  pattern: string;
  /** Literal key prefix (relative to the search directory) every match shares. */
  literalPrefix: string;
  matches(relativeKey: string): boolean;
}

export interface GlobLimits {
  patternBytes: number;
  alternatives: number;
}

/**
 * Validate a glob pattern and compile it into a matcher plus the literal key
 * prefix shared by every possible match.
 *
 * @param pattern - Caller glob, relative to the search directory
 * @param limits - Bounds on pattern size in UTF-8 bytes and on brace-expanded alternatives
 * @returns Matcher and prefix; alternatives are combined so a key matches if any alternative matches
 * @throws {DomainError} INVALID_PATTERN for oversized, NUL-containing, negated, extglob, empty or malformed patterns; UNSUPPORTED_PATH when a `..` segment would climb above the search directory
 */
export function compileGlob(pattern: string, limits: GlobLimits): CompiledGlob {
  if (Buffer.byteLength(pattern, "utf8") > limits.patternBytes)
    throw invalid(`Patterns are limited to ${limits.patternBytes} UTF-8 bytes.`);
  if (pattern.includes("\0")) throw invalid("Patterns must not contain NUL characters.");
  if (pattern.startsWith("!")) throw invalid("Leading negation is not supported.");
  if (/[?*+@!]\(/u.test(pattern)) throw invalid("Extglob syntax is not supported.");

  const alternatives = expandBraces(pattern, limits.alternatives);
  const expressions: RegExp[] = [];
  const prefixes: string[] = [];
  for (const alternative of alternatives) {
    const segments = splitSegments(alternative);
    if (segments.length === 0) throw invalid("The pattern matches no file path.");
    const parts: string[] = [];
    const literal: string[] = [];
    let literalOpen = true;
    for (const [index, segment] of segments.entries()) {
      const last = index === segments.length - 1;
      if (segment === "**") {
        literalOpen = false;
        parts.push(last ? ".*" : "(?:[^/]*/)*");
        continue;
      }
      const translated = translateSegment(segment);
      if (translated.literal !== undefined) {
        if (translated.literal === "..")
          throw new DomainError("UNSUPPORTED_PATH", "Glob patterns cannot climb above their search directory.");
        if (literalOpen) literal.push(translated.literal);
      } else {
        literalOpen = false;
      }
      parts.push(last ? translated.source : `${translated.source}/`);
    }
    expressions.push(new RegExp(`^${parts.join("")}$`, "su"));
    // A fully literal alternative contributes its own path; drop the final
    // segment so the listing prefix stays a directory boundary.
    const directoryLiteral = literalOpen ? literal.slice(0, -1) : literal;
    prefixes.push(directoryLiteral.length === 0 ? "" : `${directoryLiteral.join("/")}/`);
  }
  const literalPrefix = commonSegmentPrefix(prefixes);
  return {
    pattern,
    literalPrefix,
    matches: (relativeKey) => expressions.some((expression) => expression.test(relativeKey)),
  };
}

function splitSegments(pattern: string): string[] {
  const segments: string[] = [];
  for (const segment of pattern.split("/")) {
    if (segment === "" || segment === ".") continue;
    segments.push(segment);
  }
  return segments;
}

interface TranslatedSegment {
  source: string;
  /** The unescaped literal text when the segment has no wildcard. */
  literal?: string;
}

function translateSegment(segment: string): TranslatedSegment {
  let source = "";
  let literal = "";
  let wildcard = false;
  for (let index = 0; index < segment.length; index++) {
    const character = segment.charAt(index);
    if (character === "\\") {
      const next = segment.charAt(index + 1);
      if (next === "") throw invalid("A pattern cannot end with a backslash.");
      source += escapeRegExp(next);
      literal += next;
      index++;
      continue;
    }
    if (character === "*") {
      wildcard = true;
      if (segment.charAt(index + 1) === "*") throw invalid("'**' must be a whole path segment.");
      source += "[^/]*";
      continue;
    }
    if (character === "?") {
      wildcard = true;
      source += "[^/]";
      continue;
    }
    if (character === "[") {
      const end = classEnd(segment, index);
      wildcard = true;
      source += translateClass(segment.slice(index + 1, end));
      index = end;
      continue;
    }
    if (character === "]") throw invalid("Unmatched ']' in pattern.");
    source += escapeRegExp(character);
    literal += character;
  }
  return wildcard ? { source } : { source, literal };
}

/**
 * Index of the `]` closing the class opened at `start`.
 *
 * @param segment - Single glob path segment containing the class
 * @param start - Index of the opening `[`
 * @returns Index of the matching `]`; a `]` immediately after the opening (or after `!`/`^`) is a member, not the end
 * @throws {DomainError} INVALID_PATTERN for POSIX classes such as `[:alpha:]` or an unterminated class
 */
function classEnd(segment: string, start: number): number {
  let index = start + 1;
  if (segment.charAt(index) === "!" || segment.charAt(index) === "^") index++;
  if (segment.charAt(index) === "]") index++;
  for (; index < segment.length; index++) {
    const character = segment.charAt(index);
    if (character === "\\") {
      index++;
      continue;
    }
    if (character === "[" && segment.charAt(index + 1) === ":")
      throw invalid("POSIX character classes such as [:alpha:] are not supported.");
    if (character === "]") return index;
  }
  throw invalid("Unterminated character class in pattern.");
}

function translateClass(body: string): string {
  let negated = false;
  let index = 0;
  if (body.charAt(0) === "!" || body.charAt(0) === "^") {
    negated = true;
    index = 1;
  }
  const members: string[] = [];
  const characters: string[] = [];
  for (; index < body.length; index++) {
    let character = body.charAt(index);
    if (character === "\\") {
      index++;
      character = body.charAt(index);
    }
    characters.push(character);
  }
  if (characters.length === 0) throw invalid("Empty character class in pattern.");
  for (let index2 = 0; index2 < characters.length; index2++) {
    const low = characters[index2] ?? "";
    const dash = characters[index2 + 1];
    const high = characters[index2 + 2];
    if (dash === "-" && high !== undefined) {
      if (low > high) throw invalid(`Invalid range ${low}-${high} in character class.`);
      members.push(`${escapeClass(low)}-${escapeClass(high)}`);
      index2 += 2;
      continue;
    }
    members.push(escapeClass(low));
  }
  // A class never matches the segment separator.
  return negated ? `[^/${members.join("")}]` : `(?:(?!/)[${members.join("")}])`;
}

/**
 * Expand brace alternatives. A group without a top-level comma is literal, as
 * in Bash, so `{1..3}` is not a numeric sequence.
 *
 * @param pattern - Glob that may contain nested brace groups
 * @param maximum - Highest permitted number of expanded alternatives
 * @returns Every alternative, with nested groups expanded left to right
 * @throws {DomainError} INVALID_PATTERN when expansion would exceed `maximum` alternatives
 */
export function expandBraces(pattern: string, maximum: number): string[] {
  const results: string[] = [];
  const visit = (value: string): void => {
    const group = findBraceGroup(value);
    if (group === undefined) {
      results.push(value);
      if (results.length > maximum) throw invalid(`Brace expansion is limited to ${maximum} alternatives.`);
      return;
    }
    const head = value.slice(0, group.start);
    const tail = value.slice(group.end + 1);
    for (const option of group.options) visit(`${head}${option}${tail}`);
  };
  visit(pattern);
  return results;
}

interface BraceGroup {
  start: number;
  end: number;
  options: string[];
}

function findBraceGroup(value: string): BraceGroup | undefined {
  for (let start = 0; start < value.length; start++) {
    const character = value.charAt(start);
    if (character === "\\") {
      start++;
      continue;
    }
    if (character === "[") {
      start = skipClass(value, start);
      continue;
    }
    if (character !== "{") continue;
    let depth = 0;
    const commas: number[] = [];
    for (let index = start; index < value.length; index++) {
      const inner = value.charAt(index);
      if (inner === "\\") {
        index++;
        continue;
      }
      if (inner === "[") {
        index = skipClass(value, index);
        continue;
      }
      if (inner === "{") depth++;
      else if (inner === "}") {
        depth--;
        if (depth === 0) {
          if (commas.length === 0) break;
          const options: string[] = [];
          let previous = start + 1;
          for (const comma of commas) {
            options.push(value.slice(previous, comma));
            previous = comma + 1;
          }
          options.push(value.slice(previous, index));
          return { start, end: index, options };
        }
      } else if (inner === "," && depth === 1) commas.push(index);
    }
  }
  return undefined;
}

function skipClass(value: string, start: number): number {
  let index = start + 1;
  if (value.charAt(index) === "!" || value.charAt(index) === "^") index++;
  if (value.charAt(index) === "]") index++;
  for (; index < value.length; index++) {
    if (value.charAt(index) === "\\") {
      index++;
      continue;
    }
    if (value.charAt(index) === "]") return index;
  }
  return start;
}

function commonSegmentPrefix(prefixes: readonly string[]): string {
  const [first, ...rest] = prefixes;
  if (first === undefined) return "";
  let common = first.split("/").filter((segment) => segment !== "");
  for (const prefix of rest) {
    const segments = prefix.split("/").filter((segment) => segment !== "");
    let length = 0;
    while (length < common.length && length < segments.length && common[length] === segments[length]) length++;
    common = common.slice(0, length);
  }
  return common.length === 0 ? "" : `${common.join("/")}/`;
}

function escapeRegExp(value: string): string {
  // Only syntax characters may be escaped in a Unicode-mode expression.
  return value.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
}

function escapeClass(value: string): string {
  return value.replace(/[\\\]^-]/gu, "\\$&");
}

function invalid(message: string): DomainError {
  return new DomainError("INVALID_PATTERN", message);
}

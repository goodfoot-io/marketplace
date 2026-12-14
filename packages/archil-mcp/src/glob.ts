/**
 * Glob compilation for the native `glob` tool (docs/results.md, Paths and patterns).
 *
 * Supported: `*`, `**` (whole segment), `?`, character classes with ranges and
 * `!`/`^` negation, backslash escapes, and brace alternatives (nestable, at
 * most `limits.alternatives` after expansion; no numeric sequences). Hidden
 * entries match like any other. Leading negation and extglob are rejected. No
 * shell or regular expression supplied by the caller is ever evaluated, and
 * no regular expression is built from one: each alternative becomes a list of
 * segment matchers that are run with bounded two-pointer matching, so a
 * pattern with many wildcards cannot stall the server.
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
  if (pattern.endsWith("/"))
    throw new DomainError(
      "INVALID_PATTERN",
      "A pattern ending in '/' asks for directories, which glob never returns.",
      {
        recovery: "Remove the trailing slash to match files.",
      },
    );

  const alternatives = expandBraces(pattern, limits.alternatives);
  const matchers: PathElement[][] = [];
  const prefixes: string[] = [];
  for (const alternative of alternatives) {
    const segments = splitSegments(alternative);
    if (segments.length === 0) throw invalid("The pattern matches no file path.");
    const elements: PathElement[] = [];
    const literal: string[] = [];
    let literalOpen = true;
    for (const [index, segment] of segments.entries()) {
      if (segment === "**") {
        literalOpen = false;
        // A final `**` needs at least one segment to match: `a/**` matches below `a`, never `a` itself.
        if (index === segments.length - 1) elements.push(ANY_SEGMENT);
        if (elements.at(-1) !== GLOBSTAR) elements.push(GLOBSTAR);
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
      elements.push(translated.tokens);
    }
    matchers.push(elements);
    // A fully literal alternative contributes its own path; drop the final
    // segment so the listing prefix stays a directory boundary.
    const directoryLiteral = literalOpen ? literal.slice(0, -1) : literal;
    prefixes.push(directoryLiteral.length === 0 ? "" : `${directoryLiteral.join("/")}/`);
  }
  const literalPrefix = commonSegmentPrefix(prefixes);
  return {
    pattern,
    literalPrefix,
    matches: (relativeKey) => {
      const segments = relativeKey.split("/").map((segment) => Array.from(segment, codePoint));
      return matchers.some((elements) => matchPath(elements, segments));
    },
  };
}

/** One step of a segment pattern: a literal code point, `?`, a character class or `*`. */
type SegmentToken =
  | { kind: "literal"; codePoint: number }
  | { kind: "any" }
  | { kind: "class"; test: (codePoint: number) => boolean }
  | { kind: "star" };

/** `**` between segments: zero or more whole path segments. */
const GLOBSTAR = Symbol("globstar");
/** Exactly one path segment of any content. */
const ANY_SEGMENT: readonly SegmentToken[] = Object.freeze([{ kind: "star" }]);

type PathElement = readonly SegmentToken[] | typeof GLOBSTAR;

function codePoint(character: string): number {
  return character.codePointAt(0) ?? 0;
}

/**
 * Whether the path elements match every key segment. `**` is tried shortest
 * first and extended one segment at a time; only the most recent `**` is ever
 * revisited, so the work is bounded by elements times segments.
 *
 * @param elements - Segment matchers and `**` markers of one alternative, with no two `**` adjacent
 * @param segments - Key segments as code points, split on `/`
 * @returns True when the whole key matches
 */
function matchPath(elements: readonly PathElement[], segments: readonly (readonly number[])[]): boolean {
  let element = 0;
  let segment = 0;
  let starElement = -1;
  let starSegment = 0;
  while (segment < segments.length) {
    const current = elements[element];
    if (current === GLOBSTAR) {
      starElement = element;
      starSegment = segment;
      element++;
    } else if (current !== undefined && matchSegment(current, segments[segment] ?? [])) {
      element++;
      segment++;
    } else if (starElement >= 0) {
      element = starElement + 1;
      starSegment++;
      segment = starSegment;
    } else {
      return false;
    }
  }
  while (elements[element] === GLOBSTAR) element++;
  return element === elements.length;
}

/**
 * Whether a segment pattern matches one whole key segment, by the same
 * shortest-first walk as `matchPath` with `*` in the place of `**`.
 *
 * @param tokens - Tokens of one pattern segment
 * @param text - Code points of one key segment
 * @returns True when the tokens consume the whole segment
 */
function matchSegment(tokens: readonly SegmentToken[], text: readonly number[]): boolean {
  let token = 0;
  let position = 0;
  let starToken = -1;
  let starPosition = 0;
  while (position < text.length) {
    const current = tokens[token];
    if (current?.kind === "star") {
      starToken = token;
      starPosition = position;
      token++;
    } else if (current !== undefined && matchToken(current, text[position] ?? 0)) {
      token++;
      position++;
    } else if (starToken >= 0) {
      token = starToken + 1;
      starPosition++;
      position = starPosition;
    } else {
      return false;
    }
  }
  while (tokens[token]?.kind === "star") token++;
  return token === tokens.length;
}

function matchToken(token: Exclude<SegmentToken, { kind: "star" }>, value: number): boolean {
  if (token.kind === "literal") return token.codePoint === value;
  if (token.kind === "class") return token.test(value);
  return true;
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
  tokens: SegmentToken[];
  /** The unescaped literal text when the segment has no wildcard. */
  literal?: string;
}

function translateSegment(segment: string): TranslatedSegment {
  const tokens: SegmentToken[] = [];
  let literal = "";
  let wildcard = false;
  const pushLiteral = (text: string): void => {
    literal += text;
    for (const character of text) tokens.push({ kind: "literal", codePoint: codePoint(character) });
  };
  for (let index = 0; index < segment.length; index++) {
    const character = segment.charAt(index);
    if (character === "\\") {
      const escaped = segment.codePointAt(index + 1);
      if (escaped === undefined) throw invalid("A pattern cannot end with a backslash.");
      const next = String.fromCodePoint(escaped);
      pushLiteral(next);
      index += next.length;
      continue;
    }
    if (character === "*") {
      wildcard = true;
      if (segment.charAt(index + 1) === "*") throw invalid("'**' must be a whole path segment.");
      tokens.push({ kind: "star" });
      continue;
    }
    if (character === "?") {
      wildcard = true;
      tokens.push({ kind: "any" });
      continue;
    }
    if (character === "[") {
      const end = classEnd(segment, index);
      wildcard = true;
      tokens.push({ kind: "class", test: translateClass(segment.slice(index + 1, end)) });
      index = end;
      continue;
    }
    if (character === "]") throw invalid("Unmatched ']' in pattern.");
    const whole = String.fromCodePoint(segment.codePointAt(index) ?? 0);
    pushLiteral(whole);
    index += whole.length - 1;
  }
  return wildcard ? { tokens } : { tokens, literal };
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

function translateClass(body: string): (codePoint: number) => boolean {
  const characters = Array.from(body);
  let negated = false;
  let index = 0;
  if (characters[0] === "!" || characters[0] === "^") {
    negated = true;
    index = 1;
  }
  const members: number[] = [];
  for (; index < characters.length; index++) {
    let character = characters[index] ?? "";
    if (character === "\\") {
      index++;
      character = characters[index] ?? "";
    }
    members.push(codePoint(character));
  }
  if (members.length === 0) throw invalid("Empty character class in pattern.");
  const ranges: (readonly [number, number])[] = [];
  for (let member = 0; member < members.length; member++) {
    const low = members[member] ?? 0;
    const high = members[member + 2];
    if (members[member + 1] === DASH && high !== undefined) {
      if (low > high)
        throw invalid(`Invalid range ${String.fromCodePoint(low)}-${String.fromCodePoint(high)} in character class.`);
      ranges.push([low, high]);
      member += 2;
      continue;
    }
    ranges.push([low, low]);
  }
  // Key segments never hold the separator, so a negated class cannot match it either.
  return (value) => ranges.some(([low, high]) => value >= low && value <= high) !== negated;
}

const DASH = codePoint("-");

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

function invalid(message: string): DomainError {
  return new DomainError("INVALID_PATTERN", message);
}

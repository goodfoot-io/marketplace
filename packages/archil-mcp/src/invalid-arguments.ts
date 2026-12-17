/**
 * Teaching text for a tool call whose arguments fail schema validation. The
 * schemas stay strict and no key is ever accepted in place of another; the
 * `INVALID_ARGUMENT` text is the only channel that teaches the right shape.
 *
 * The message lists the problems, unknown keys first with the nearest
 * accepted key, then the keys the tool accepts (and the keys of a nested
 * object that held an unknown key). The recovery shows a minimal valid call,
 * after any advice a schema refinement declared for one of the issues.
 * The accepted keys are derived from the published JSON Schema, so they
 * cannot drift from what the schema enforces. Both texts fit the error
 * detail cap by construction: the accepted-keys sentences are built first,
 * and the problem list fills what is left.
 *
 * @summary Accepted keys, nearest-key suggestions and an example call for INVALID_ARGUMENT
 */

import { z } from "zod";
import { type InputSchemas, TOOL_EXAMPLES, type ToolName } from "./contracts.js";
import { ERROR_DETAIL_BYTES, sanitize } from "./errors.js";

/**
 * UTF-8 bytes reserved in the message for the accepted-keys sentences. The
 * problem list fills what is left of `ERROR_DETAIL_BYTES`, so the sentences
 * that teach the shape are never the part a length cap cuts.
 */
export const ACCEPTED_KEYS_BYTES = 440;

/** One validation issue as zod reports it; only the fields the guide reads. */
export interface ArgumentIssue {
  /** zod's issue code, such as `unrecognized_keys` or `invalid_type`. */
  code?: string;
  /** Path to the value at fault; for an unknown key, the path of the object holding it. */
  path: ReadonlyArray<PropertyKey>;
  /** zod's message for the issue. */
  message: string;
  /** The unknown keys of an `unrecognized_keys` issue. */
  keys?: readonly string[];
  /** A refinement's own parameters; `recovery` is advice that a generic example call cannot give. */
  params?: { recovery?: unknown };
}

/** Turns one call's validation issues into the `INVALID_ARGUMENT` message and recovery. */
export type ArgumentGuide = (issues: readonly ArgumentIssue[]) => { message: string; recovery: string };

/**
 * The advice the first issue that declares one carries in `params.recovery`,
 * such as the env refinement's pointer to where PATH belongs.
 *
 * @param issues - The call's validation issues
 * @returns The declared recovery, or undefined when no issue declares one
 */
export function declaredRecovery(issues: readonly ArgumentIssue[]): string | undefined {
  for (const issue of issues) if (typeof issue.params?.recovery === "string") return issue.params.recovery;
  return undefined;
}

/** Longest echo of a caller's key, in characters. */
const KEY_ECHO_CHARS = 40;
/** Longest echo of one zod message, in characters; every schema message must fit it. */
export const ISSUE_ECHO_CHARS = 120;
/** Issues other than unknown keys shown at most. */
const OTHER_ISSUES = 3;
/** Room kept for the `; and N more` suffix when the problem list is cut. */
const MORE_BYTES = 24;
/** The most the join between the problem list and the accepted keys costs: `. `. */
const JOIN_BYTES = 2;
/** Normalized keys longer than this get no suggestion; no accepted key is close to one. */
const SUGGESTIBLE_CHARS = 64;

/**
 * Keys this server renamed, by normalized old name. A rename is only ever a
 * hint in the error text: the old name is never accepted.
 */
const RENAMED_KEYS: Readonly<Record<string, string>> = Object.freeze({
  charoffset: "lineCharOffset",
  nextcharoffset: "lineCharOffset",
});

/**
 * The accepted key a mistyped, foreign or retired key most likely meant. The
 * tiers below are tried narrowest first; the first tier that matches any
 * accepted key decides, and it must match exactly one, because an ambiguous
 * hint is as misleading as a wrong one:
 *
 * 0. a key this server renamed (`charOffset` to `lineCharOffset`);
 * 1. equal after lower-casing and dropping everything but letters and digits (`max_outputBytes`);
 * 2. an edit distance of at most a fifth of the accepted key's length (`checkoutPath`);
 * 3. a one-word key of at least three characters whose characters appear in
 *    order in the accepted key, starting with its first, and that is not one
 *    of its words (`cmd`);
 * 4. the same first word as an accepted key of two or more words, where
 *    every other word of the sent key agrees with one of that key's other
 *    words (`old_string`, `waitMs`, `max_output_tokens`, `memoryMib`); a
 *    one-word key must equal that first word, and the rest of the accepted
 *    key may only give a unit or measure (`timeout`, `vcpus`, `memory`; not
 *    `replace` for `replaceAll` or `close` for `closeStdin`);
 * 5. the sent key ends with the whole accepted key (`file_path` to `path`,
 *    `max_wait_seconds` to `waitSeconds`), its other words naming no other
 *    accepted key, or is the accepted key without a leading `max`, `min`,
 *    `num` or `total` (`outputBytes` to `maxOutputBytes`).
 *
 * Words agree when they are equal, one starts the other (three characters at
 * least), or they name the same thing (`string` and `text`, `ms` and
 * `seconds`, `tokens` and `bytes`). Tier 4 asks every other word to agree
 * because a shared first word alone is often a generic modifier: `max_wait`
 * is not `maxOutputBytes`, and `wait_until` is not `waitSeconds`. It also
 * rejects a key whose words hold the whole of a different accepted key:
 * `lineOffset` could mean `offset`. A compound's head is its last word, so
 * `from_line` names a line, not a `from`, and tier 5 never trims anything
 * but a size modifier off the accepted key: `stdin` is not `closeStdin`.
 * Tier 5 refuses an ending whose leading words point at another key:
 * `lineOffset` might be `offset` or `lineCharOffset`, and `wait_until` might
 * be `until` or `waitSeconds`.
 *
 * @param key - The key the caller sent
 * @param accepted - The keys accepted at that level, in declaration order
 * @returns The suggested accepted key, or undefined when none is close enough and unambiguous
 */
export function nearestKey(key: string, accepted: readonly string[]): string | undefined {
  const sent = normalize(key);
  if (sent.length === 0 || sent.length > SUGGESTIBLE_CHARS) return undefined;
  const renamed = RENAMED_KEYS[sent];
  if (renamed !== undefined && accepted.includes(renamed)) return renamed;
  const sentForms = forms(key);
  const candidates = accepted.map((name) => ({ name, forms: forms(name) }));
  for (const tier of TIERS) {
    const matches = candidates.filter((candidate) =>
      tier(
        sentForms,
        candidate.forms,
        candidates.filter((other) => other !== candidate).map((other) => other.forms),
      ),
    );
    if (matches.length === 1) return matches[0]?.name;
    if (matches.length > 1) return undefined;
  }
  return undefined;
}

/** The forms of a key the tiers compare. */
interface KeyForms {
  /** Lower-cased, letters and digits only. */
  normalized: string;
  /** Lower-cased words split at `_`, `-` and camelCase. */
  words: readonly string[];
}

/** One suggestion tier: whether a sent key matches an accepted key, given the other accepted keys. */
type Tier = (sent: KeyForms, target: KeyForms, others: readonly KeyForms[]) => boolean;

/** Words that name the same thing in a key, by class. */
const SYNONYMS: ReadonlyArray<ReadonlySet<string>> = [
  new Set(["string", "str", "text"]),
  new Set(["ms", "msec", "millis", "milliseconds", "s", "sec", "secs", "seconds"]),
  new Set(["tokens", "token", "bytes", "byte", "chars", "characters"]),
  new Set(["mem", "memory", "ram"]),
];

/**
 * Words that only give a key's unit or measure. A one-word key may stand for
 * an accepted key whose other words are all of these: `timeout` for
 * `timeoutSeconds`, `vcpus` for `vcpuCount`, but not `replace` for `replaceAll`.
 */
const MEASURE_WORDS: ReadonlySet<string> = new Set(["seconds", "ms", "count", "size", "mib", "bytes", "id"]);

/**
 * A word without a plural `s` (`vcpus` to `vcpu`; `stdin`, `class` unchanged).
 *
 * @param word - A lower-case word
 * @returns The word with one trailing `s` dropped when it reads as a plural
 */
function singular(word: string): string {
  return word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

/**
 * Whether two key words are the same word, ignoring a plural `s` and synonyms.
 *
 * @param a - One lower-case word
 * @param b - Another lower-case word
 * @returns True when the words are equal in that sense
 */
function sameWord(a: string, b: string): boolean {
  return singular(a) === singular(b) || SYNONYMS.some((group) => group.has(a) && group.has(b));
}

/** Leading words an accepted key may carry that a caller often leaves out. */
const SIZE_MODIFIERS: ReadonlySet<string> = new Set(["max", "min", "num", "total"]);

/**
 * Whether two key words mean the same: equal, one starting the other (three
 * characters at least), or in one synonym class.
 *
 * @param a - One lower-case word
 * @param b - Another lower-case word
 * @returns True when the words agree
 */
function wordsAgree(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a))) return true;
  return SYNONYMS.some((group) => group.has(a) && group.has(b));
}

/**
 * Both forms of a key.
 *
 * @param key - A key name
 * @returns Its normalized form and its words
 */
function forms(key: string): KeyForms {
  return { normalized: normalize(key), words: words(key) };
}

/**
 * Tier 1: equal once case and punctuation are ignored.
 *
 * @param sent - The key the caller sent, in both forms
 * @param target - One accepted key, in both forms
 * @returns Whether the normalized forms are equal
 */
function sameKey(sent: KeyForms, target: KeyForms): boolean {
  return sent.normalized === target.normalized;
}

/**
 * Tier 2: an edit distance of at most a fifth of the accepted key's length.
 *
 * @param sent - The key the caller sent, in both forms
 * @param target - One accepted key, in both forms
 * @returns Whether the normalized forms are that close
 */
function closeSpelling(sent: KeyForms, target: KeyForms): boolean {
  const allowed = Math.floor(target.normalized.length / 5);
  return (
    Math.abs(sent.normalized.length - target.normalized.length) <= allowed &&
    editDistance(sent.normalized, target.normalized) <= allowed
  );
}

/**
 * Tier 3: a one-word key of at least three characters found in order in the
 * accepted key, starting with its first character, that is not itself one of
 * the accepted key's words (a whole word is tier 4's to judge).
 *
 * @param sent - The key the caller sent, in both forms
 * @param target - One accepted key, in both forms
 * @returns Whether the sent key abbreviates the accepted one
 */
function abbreviation(sent: KeyForms, target: KeyForms): boolean {
  return (
    sent.words.length === 1 &&
    !target.words.some((word) => sameWord(word, sent.normalized)) &&
    sent.normalized.length >= 3 &&
    sent.normalized[0] === target.normalized[0] &&
    isSubsequence(sent.normalized, target.normalized)
  );
}

/**
 * Tier 4: the same first word as an accepted key of two or more words, every
 * other sent word agreeing with one of its other words, and no other accepted
 * key spelled out whole by the sent words. A one-word key must be that first
 * word exactly (plural and synonyms aside), and the accepted key's other words
 * must only give a unit or measure.
 *
 * @param sent - The key the caller sent, in both forms
 * @param target - One accepted key, in both forms
 * @param others - The other accepted keys at the same level
 * @returns Whether the keys share their first word and nothing contradicts it
 */
function sharedFirstWord(sent: KeyForms, target: KeyForms, others: readonly KeyForms[]): boolean {
  const [first = "", ...rest] = sent.words;
  const [other = "", ...targetRest] = target.words;
  if (targetRest.length === 0 || Math.min(first.length, other.length) < 3) return false;
  if (rest.length === 0) {
    if (!sameWord(first, other) || !targetRest.every((word) => MEASURE_WORDS.has(word))) return false;
  } else if (!wordsAgree(first, other)) return false;
  if (!rest.every((word) => targetRest.some((candidate) => wordsAgree(word, candidate)))) return false;
  return !others.some((key) => key.words.every((word) => sent.words.some((sentWord) => wordsAgree(sentWord, word))));
}

/**
 * Tier 5: the sent key ends with the whole accepted key at a word boundary,
 * its dropped leading words naming no other accepted key (a size modifier
 * aside), or the sent key is the accepted key without a leading size modifier.
 *
 * @param sent - The key the caller sent, in both forms
 * @param target - One accepted key, in both forms
 * @param others - The other accepted keys at the same level
 * @returns Whether one key is the other with whole leading words dropped
 */
function sharedEnding(sent: KeyForms, target: KeyForms, others: readonly KeyForms[]): boolean {
  if (Math.min(sent.normalized.length, target.normalized.length) < 4) return false;
  const dropped = leadingWordsBefore(sent.words, target.normalized);
  if (dropped !== undefined)
    return !dropped.some(
      (word) => !SIZE_MODIFIERS.has(word) && others.some((key) => key.words.some((other) => wordsAgree(word, other))),
    );
  const [modifier = "", ...rest] = target.words;
  return SIZE_MODIFIERS.has(modifier) && rest.join("") === sent.normalized;
}

/**
 * The leading words of a key whose remaining words spell another key exactly.
 *
 * @param words - The longer key's words
 * @param ending - The shorter key, normalized
 * @returns The words before that ending, or undefined when no run of trailing whole words equals it
 */
function leadingWordsBefore(words: readonly string[], ending: string): readonly string[] | undefined {
  for (let start = words.length - 1; start > 0; start--)
    if (normalize(words.slice(start).join("")) === ending) return words.slice(0, start);
  return undefined;
}

/** The suggestion tiers 1 to 5, narrowest first; see {@link nearestKey}. */
const TIERS: readonly Tier[] = [sameKey, closeSpelling, abbreviation, sharedFirstWord, sharedEnding];

/**
 * Lower-case a key and drop everything but letters and digits.
 *
 * @param key - A key name
 * @returns The normalized form compared by the suggestion tiers
 */
function normalize(key: string): string {
  return key.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * Split a key into lower-case words at `_`, `-`, spaces and camelCase boundaries.
 *
 * @param key - A key name
 * @returns The key's words, in order
 */
function words(key: string): string[] {
  return key
    .replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, "$1 $2")
    .split(/[\s_-]+/u)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
}

/**
 * Whether every character of `short` appears in `long` in the same order.
 *
 * @param short - The characters to find
 * @param long - The text to find them in
 * @returns True when `short` is a subsequence of `long`
 */
function isSubsequence(short: string, long: string): boolean {
  let found = 0;
  for (let index = 0; index < long.length && found < short.length; index++) if (long[index] === short[found]) found++;
  return found === short.length;
}

/**
 * Levenshtein distance between two short strings.
 *
 * @param a - First string
 * @param b - Second string
 * @returns The fewest single-character insertions, deletions and substitutions turning `a` into `b`
 */
function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let row = 1; row <= a.length; row++) {
    const current = [row];
    for (let column = 1; column <= b.length; column++) {
      const substitution = (previous[column - 1] ?? 0) + (a[row - 1] === b[column - 1] ? 0 : 1);
      current.push(Math.min((previous[column] ?? 0) + 1, (current[column - 1] ?? 0) + 1, substitution));
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

/** The part of a JSON Schema node the guide walks. */
interface SchemaNode {
  properties?: Record<string, unknown>;
  required?: string[];
  items?: unknown;
}

/** An object schema's keys, required first. */
interface ObjectKeys {
  /** Accepted keys in declaration order. */
  keys: readonly string[];
  /** The rendered list: required keys first and marked, then optional keys. */
  sentence: string;
}

/**
 * Build the per-tool argument guides from the published input schemas. Each
 * tool's JSON Schema is converted on its first invalid call and cached.
 *
 * @param schemas - The input schema of every tool
 * @returns A function giving each tool's guide
 */
export function createArgumentGuide(schemas: InputSchemas): (tool: ToolName) => ArgumentGuide {
  const roots = new Map<ToolName, SchemaNode>();
  const rootOf = (tool: ToolName): SchemaNode => {
    let root = roots.get(tool);
    if (root === undefined) {
      root = z.toJSONSchema(schemas[tool], { io: "input" }) as SchemaNode;
      roots.set(tool, root);
    }
    return root;
  };
  return (tool) => (issues) => {
    const root = rootOf(tool);
    const tail = acceptedKeysTail(tool, root, issues);
    const budget = ERROR_DETAIL_BYTES - byteLength(tail) - JOIN_BYTES;
    const problems = problemList(root, issues, budget);
    const message = problems === "" ? tail : `${problems}${/[.!?]$/u.test(problems) ? "" : "."} ${tail}`;
    const advice = issues.some(isUnknownKeys) ? "Send only accepted keys" : "Correct the arguments";
    const example = `${advice}, for example: ${tool} ${JSON.stringify(TOOL_EXAMPLES[tool])}`;
    // Advice the schema declared for an issue comes first; the example call still shows a valid shape.
    const declared = declaredRecovery(issues);
    return { message, recovery: declared === undefined ? example : `${declared} ${example}` };
  };
}

/**
 * The accepted-keys sentences: the tool's own keys, then the keys of each
 * nested object that held an unknown key, once per schema position.
 *
 * @param tool - The tool called
 * @param root - The tool's input JSON Schema
 * @param issues - The call's validation issues
 * @returns The sentences, joined by spaces
 */
function acceptedKeysTail(tool: ToolName, root: SchemaNode, issues: readonly ArgumentIssue[]): string {
  const sentences = [`${tool} accepts: ${objectKeys(root)?.sentence ?? "no keys"}.`];
  for (const issue of issues) {
    if (!isUnknownKeys(issue) || issue.path.length === 0) continue;
    const nested = objectKeys(nodeAt(root, issue.path));
    if (nested === undefined) continue;
    const last = issue.path[issue.path.length - 1];
    const sentence =
      typeof last === "number"
        ? `Each ${positionText(issue.path.slice(0, -1))} item accepts: ${nested.sentence}.`
        : `${positionText(issue.path)} accepts: ${nested.sentence}.`;
    if (!sentences.includes(sentence)) sentences.push(sentence);
  }
  return sentences.join(" ");
}

/**
 * The problem list: one entry per unknown key first, then up to three other
 * issues, cut with `and N more` where it would pass the budget. Entries are
 * built one at a time and the walk stops at the first that does not fit, so a
 * call with thousands of unknown keys costs no more than the entries shown.
 *
 * @param root - The tool's input JSON Schema
 * @param issues - The call's validation issues
 * @param budget - UTF-8 bytes the list may use
 * @returns The entries joined by `; `
 */
function problemList(root: SchemaNode, issues: readonly ArgumentIssue[], budget: number): string {
  const others = issues.filter((issue) => !isUnknownKeys(issue));
  const total = issues.reduce((sum, issue) => sum + (isUnknownKeys(issue) ? issue.keys.length : 0), others.length);
  const shown: string[] = [];
  let used = 0;
  // How many of the shown entries still leave room for the `and N more` suffix.
  let withRoomForMore = 0;
  for (const entry of problemEntries(root, issues, others)) {
    const cost = byteLength(entry) + (shown.length === 0 ? 0 : 2);
    if (used + cost > budget) break;
    shown.push(entry);
    used += cost;
    if (used <= budget - MORE_BYTES) withRoomForMore = shown.length;
  }
  if (shown.length === total) return shown.join("; ");
  const kept = shown.slice(0, withRoomForMore);
  kept.push(`and ${total - kept.length} more`);
  return kept.join("; ");
}

/**
 * The problem entries in order, each built only when asked for.
 *
 * @param root - The tool's input JSON Schema
 * @param issues - The call's validation issues
 * @param others - The issues that are not unknown keys
 * @yields One entry per unknown key, then one per other issue, at most three of those
 */
function* problemEntries(
  root: SchemaNode,
  issues: readonly ArgumentIssue[],
  others: readonly ArgumentIssue[],
): Generator<string> {
  for (const issue of issues) {
    if (!isUnknownKeys(issue)) continue;
    const accepted = objectKeys(nodeAt(root, issue.path))?.keys;
    for (const key of issue.keys) {
      const suggestion = accepted === undefined ? undefined : nearestKey(key, accepted);
      yield `${pathPrefix(issue.path)}unknown key ${quote(key)}${suggestion === undefined ? "" : ` (did you mean ${JSON.stringify(suggestion)}?)`}`;
    }
  }
  for (const issue of others.slice(0, OTHER_ISSUES))
    yield `${pathPrefix(issue.path)}${sanitize(head(issue.message, ISSUE_ECHO_CHARS))}`;
}

/**
 * Whether an issue reports unknown keys and carries them.
 *
 * @param issue - A validation issue
 * @returns True for an `unrecognized_keys` issue with its keys
 */
function isUnknownKeys(issue: ArgumentIssue): issue is ArgumentIssue & { keys: readonly string[] } {
  return issue.code === "unrecognized_keys" && Array.isArray(issue.keys);
}

/**
 * Walk a JSON Schema along an issue path, a number stepping into array items.
 *
 * @param root - The schema to start from
 * @param path - Property names and array indexes
 * @returns The schema node at the path, or undefined when the path leaves the schema
 */
function nodeAt(root: SchemaNode, path: ReadonlyArray<PropertyKey>): SchemaNode | undefined {
  let node: unknown = root;
  for (const segment of path) {
    if (!isNode(node)) return undefined;
    node = typeof segment === "number" ? node.items : node.properties?.[String(segment)];
  }
  return isNode(node) ? node : undefined;
}

function isNode(value: unknown): value is SchemaNode {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The keys an object schema accepts.
 *
 * @param node - A schema node, or undefined
 * @returns The keys and their rendered list, or undefined when the node declares no properties
 */
function objectKeys(node: SchemaNode | undefined): ObjectKeys | undefined {
  if (node?.properties === undefined) return undefined;
  const keys = Object.keys(node.properties);
  const required = new Set(node.required ?? []);
  const sentence = [
    ...keys.filter((key) => required.has(key)).map((key) => `${key} (required)`),
    ...keys.filter((key) => !required.has(key)),
  ].join(", ");
  return { keys, sentence };
}

/**
 * An issue path as `edits.0: `, or nothing at the root.
 *
 * @param path - Property names and array indexes
 * @returns The prefix for a problem entry
 */
function pathPrefix(path: ReadonlyArray<PropertyKey>): string {
  return path.length === 0 ? "" : `${positionText(path)}: `;
}

/**
 * Render a path with dots. A segment that is not a plain identifier, such as
 * a caller's `env` key, is cut and quoted so it cannot reshape the text.
 *
 * @param path - Property names and array indexes
 * @returns The path text
 */
function positionText(path: ReadonlyArray<PropertyKey>): string {
  return path
    .map((segment) => {
      if (typeof segment === "number") return String(segment);
      const text = String(segment);
      return /^[A-Za-z_$][\w$]{0,63}$/u.test(text) ? text : quote(text);
    })
    .join(".");
}

/**
 * The first characters of a text, counted in code points.
 *
 * @param text - Any text
 * @param characters - Most code points to keep
 * @returns The text, cut with `…` when it was longer
 */
function head(text: string, characters: number): string {
  let kept = "";
  let count = 0;
  for (const character of text) {
    if (count === characters) return `${kept}…`;
    kept += character;
    count++;
  }
  return kept;
}

/**
 * Echo a caller's text as a short JSON string. Besides what JSON escapes, line
 * and paragraph separators, bidirectional overrides and other invisible
 * format or control characters are escaped, so an echo cannot reshape or
 * reorder the text around it.
 *
 * @param text - A key or path segment the caller sent
 * @returns The first 40 characters, sanitized and quoted
 */
function quote(text: string): string {
  return JSON.stringify(sanitize(head(text, KEY_ECHO_CHARS))).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (character) =>
    Array.from(
      { length: character.length },
      (_, index) => `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`,
    ).join(""),
  );
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * Teaching text for a tool call whose arguments fail schema validation. The
 * schemas stay strict and no key is ever accepted in place of another; the
 * `INVALID_ARGUMENT` text is the only channel that teaches the right shape.
 *
 * The message lists the problems, unknown keys first with the nearest
 * accepted key, then the keys the tool accepts (and the keys of a nested
 * object that held an unknown key). The recovery shows a minimal valid call.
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
}

/** Turns one call's validation issues into the `INVALID_ARGUMENT` message and recovery. */
export type ArgumentGuide = (issues: readonly ArgumentIssue[]) => { message: string; recovery: string };

/** Longest echo of a caller's key, in characters. */
const KEY_ECHO_CHARS = 40;
/** Longest echo of one zod message, in characters. */
const ISSUE_ECHO_CHARS = 120;
/** Issues other than unknown keys shown at most. */
const OTHER_ISSUES = 3;
/** Room kept for the `; and N more` suffix when the problem list is cut. */
const MORE_BYTES = 24;
/** Normalized keys longer than this get no suggestion; no accepted key is close to one. */
const SUGGESTIBLE_CHARS = 64;

/**
 * The accepted key a mistyped or foreign key most likely meant. Each accepted
 * key is tested against four tiers, narrowest first, and the best tier wins,
 * then the smaller edit distance, then declaration order:
 *
 * 1. equal after lower-casing and dropping everything but letters and digits (`max_outputBytes`);
 * 2. an edit distance of at most a fifth of the accepted key's length (`checkoutPath`);
 * 3. at least three characters that appear in order in the accepted key, starting with its first (`cmd`);
 * 4. the same first word of at least three characters (`old_string`, `waitMs`, `max_output_tokens`).
 *
 * Plain edit distance alone would need a threshold loose enough to reach
 * `old_string` from `oldText` (5) and `cmd` from `command` (4), which also
 * suggests nonsense for short keys. No suggestion is better than a wrong one.
 *
 * @param key - The key the caller sent
 * @param accepted - The keys accepted at that level, in declaration order
 * @returns The suggested accepted key, or undefined when none is close enough to be trusted
 */
export function nearestKey(key: string, accepted: readonly string[]): string | undefined {
  const sent = normalize(key);
  if (sent.length === 0 || sent.length > SUGGESTIBLE_CHARS) return undefined;
  const sentFirstWord = words(key)[0] ?? "";
  let best: { key: string; tier: number; distance: number } | undefined;
  for (const candidate of accepted) {
    const target = normalize(candidate);
    const tier = matchTier(sent, sentFirstWord, target, words(candidate)[0] ?? "");
    if (tier === undefined) continue;
    const distance = editDistance(sent, target);
    if (best === undefined || tier < best.tier || (tier === best.tier && distance < best.distance))
      best = { key: candidate, tier, distance };
  }
  return best?.key;
}

/**
 * The narrowest tier at which a sent key matches an accepted key.
 *
 * @param sent - The sent key, normalized
 * @param sentFirstWord - The sent key's first word, lower-cased
 * @param target - The accepted key, normalized
 * @param targetFirstWord - The accepted key's first word, lower-cased
 * @returns 1 to 4, or undefined when no tier applies
 */
function matchTier(sent: string, sentFirstWord: string, target: string, targetFirstWord: string): number | undefined {
  if (sent === target) return 1;
  const allowed = Math.floor(target.length / 5);
  if (Math.abs(sent.length - target.length) <= allowed && editDistance(sent, target) <= allowed) return 2;
  if (sent.length >= 3 && sent[0] === target[0] && isSubsequence(sent, target)) return 3;
  if (sentFirstWord.length >= 3 && sentFirstWord === targetFirstWord) return 4;
  return undefined;
}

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
    const budget = ERROR_DETAIL_BYTES - byteLength(tail) - 1;
    const problems = problemList(root, issues, budget);
    const message = problems === "" ? tail : `${problems}${/[.!?]$/u.test(problems) ? "" : "."} ${tail}`;
    return {
      message,
      recovery: `Send only accepted keys, for example: ${tool} ${JSON.stringify(TOOL_EXAMPLES[tool])}`,
    };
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
 * issues, cut with `and N more` where it would pass the budget.
 *
 * @param root - The tool's input JSON Schema
 * @param issues - The call's validation issues
 * @param budget - UTF-8 bytes the list may use
 * @returns The entries joined by `; `
 */
function problemList(root: SchemaNode, issues: readonly ArgumentIssue[], budget: number): string {
  const entries: string[] = [];
  for (const issue of issues) {
    if (!isUnknownKeys(issue)) continue;
    const accepted = objectKeys(nodeAt(root, issue.path))?.keys;
    for (const key of issue.keys) {
      const suggestion = accepted === undefined ? undefined : nearestKey(key, accepted);
      const echo = JSON.stringify(sanitize(head(key, KEY_ECHO_CHARS)));
      entries.push(
        `${pathPrefix(issue.path)}unknown key ${echo}${suggestion === undefined ? "" : ` (did you mean ${JSON.stringify(suggestion)}?)`}`,
      );
    }
  }
  const others = issues.filter((issue) => !isUnknownKeys(issue));
  for (const issue of others.slice(0, OTHER_ISSUES))
    entries.push(`${pathPrefix(issue.path)}${sanitize(head(issue.message, ISSUE_ECHO_CHARS))}`);
  const total = entries.length + Math.max(0, others.length - OTHER_ISSUES);
  const all = entries.join("; ");
  if (entries.length === total && byteLength(all) <= budget) return all;
  const shown: string[] = [];
  let used = 0;
  for (const entry of entries) {
    const cost = byteLength(entry) + (shown.length === 0 ? 0 : 2);
    if (used + cost > budget - MORE_BYTES) break;
    shown.push(entry);
    used += cost;
  }
  shown.push(`and ${total - shown.length} more`);
  return shown.join("; ");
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
      return /^[A-Za-z_$][\w$]{0,63}$/u.test(text) ? text : JSON.stringify(sanitize(head(text, KEY_ECHO_CHARS)));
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

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

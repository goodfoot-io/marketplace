/**
 * Teaching text for a tool call whose arguments fail schema validation. The
 * schemas stay strict and no key is ever accepted in place of another; the
 * `INVALID_ARGUMENT` text is the only channel that teaches the right shape.
 *
 * @summary Accepted keys, nearest-key suggestions and an example call for INVALID_ARGUMENT
 */

import type { InputSchemas, ToolName } from "./contracts.js";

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

/**
 * The accepted key a mistyped or foreign key most likely meant.
 *
 * @param key - The key the caller sent
 * @param accepted - The keys accepted at that level, in declaration order
 * @returns The suggested accepted key, or undefined when none is close enough to be trusted
 * @throws Error until implemented
 */
export function nearestKey(key: string, accepted: readonly string[]): string | undefined {
  void key;
  void accepted;
  throw new Error("Not Implemented");
}

/**
 * Build the per-tool argument guides from the published input schemas.
 *
 * @param schemas - The input schema of every tool
 * @returns A function giving each tool's guide
 */
export function createArgumentGuide(schemas: InputSchemas): (tool: ToolName) => ArgumentGuide {
  void schemas;
  return () => () => {
    throw new Error("Not Implemented");
  };
}

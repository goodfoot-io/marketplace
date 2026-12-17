/**
 * Checkout path policy for `exec_command`.
 *
 * Relative inputs resolve from /mnt/archil and absolute inputs must be
 * /mnt/archil or below it. Repeated slashes and `.` collapse; `..` is allowed
 * only while the result stays under /mnt/archil. The mount root, the reserved
 * `.archil` namespace, duplicates after normalization and paths nested under
 * another requested path are rejected with `INVALID_ARGUMENT`.
 *
 * @summary Normalization and validation of exec_command checkout paths
 */

import { WORKSPACE_ROOT } from "./config.js";
import { DomainError } from "./errors.js";

/** Default time serverless and dedicated checkout acquisition waits for a delegation. */
export const CHECKOUT_QUEUE_MS = 5000;
/** Longest checkout wait a caller may request with `checkoutWaitSeconds`. */
export const MAX_CHECKOUT_WAIT_SECONDS = 600;
/** Most paths one checkout request may name. */
export const MAX_CHECKOUT_PATHS = 16;
/** Longest checkout path, in UTF-16 characters, matching the published schema bound. */
export const MAX_CHECKOUT_PATH_CHARS = 4096;

export interface CheckoutPath {
  /** Normalized guest path under /mnt/archil. */
  absolute: string;
  /** Path relative to the disk root, without a leading slash. */
  relative: string;
  /** Normalized path segments below the disk root. */
  segments: readonly string[];
}

/**
 * Validate and normalize the checkout paths of one execution.
 *
 * @param raw - Caller-supplied paths, absolute under /mnt/archil or relative to it; undefined or empty means none
 * @returns Canonical paths sorted by their disk-relative path
 * @throws {DomainError} INVALID_ARGUMENT when the list is too long, an entry is invalid or reserved, or entries duplicate or nest
 */
export function normalizeCheckoutPaths(raw: readonly string[] | undefined): CheckoutPath[] {
  if (raw === undefined || raw.length === 0) return [];
  if (raw.length > MAX_CHECKOUT_PATHS)
    throw new DomainError("INVALID_ARGUMENT", `checkoutPaths allows at most ${MAX_CHECKOUT_PATHS} paths.`);
  const seen = new Set<string>();
  const paths: CheckoutPath[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") throw new DomainError("INVALID_ARGUMENT", "checkoutPaths entries must be strings.");
    if (entry.length > MAX_CHECKOUT_PATH_CHARS)
      throw new DomainError("INVALID_ARGUMENT", `checkoutPaths entry exceeds ${MAX_CHECKOUT_PATH_CHARS} characters.`);
    if (entry.includes("\0")) throw new DomainError("INVALID_ARGUMENT", "checkoutPaths entries must not contain NUL.");
    const segments = resolveSegments(entry);
    if (segments.length === 0)
      throw new DomainError(
        "INVALID_ARGUMENT",
        `checkoutPaths entry ${JSON.stringify(abbreviate(entry))} is the mount root.`,
      );
    if (segments[0] === ".archil")
      throw new DomainError(
        "INVALID_ARGUMENT",
        `checkoutPaths entry ${JSON.stringify(abbreviate(entry))} is inside the reserved .archil namespace.`,
      );
    const relative = segments.join("/");
    if (seen.has(relative))
      throw new DomainError(
        "INVALID_ARGUMENT",
        `checkoutPaths contains duplicate path ${JSON.stringify(`/mnt/archil/${relative}`)}.`,
      );
    seen.add(relative);
    paths.push({ absolute: `${WORKSPACE_ROOT}/${relative}`, relative, segments });
  }
  for (const path of paths) {
    for (const other of paths) {
      if (path === other) continue;
      if (isPrefix(path.segments, other.segments))
        throw new DomainError(
          "INVALID_ARGUMENT",
          `checkoutPaths entry ${JSON.stringify(path.absolute)} contains another requested path ${JSON.stringify(other.absolute)}.`,
        );
    }
  }
  paths.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0));
  return paths;
}

/**
 * Resolve a provider-reported delegation path to the canonical workspace path used in the ledger.
 *
 * @param path - Best-effort path reported by `listDelegations`, which may be disk-relative, absolute under /mnt/archil, `/`, or absent
 * @returns The canonical absolute path under /mnt/archil, or undefined when the provider omitted the path
 */
export function delegationWorkspacePath(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  if (path === "/" || path === "" || path === WORKSPACE_ROOT) return WORKSPACE_ROOT;
  if (path.startsWith(`${WORKSPACE_ROOT}/`)) {
    return workspacePath(normalizeKnownPath(path.slice(WORKSPACE_ROOT.length + 1)));
  }
  if (path.startsWith("/")) return undefined;
  return workspacePath(normalizeKnownPath(path));
}

function workspacePath(relative: string | undefined): string | undefined {
  if (relative === undefined) return undefined;
  return relative === "" ? WORKSPACE_ROOT : `${WORKSPACE_ROOT}/${relative}`;
}

function resolveSegments(raw: string): string[] {
  const parts = raw.split("/").filter((segment) => segment !== "" && segment !== ".");
  let rest: string[];
  if (raw.startsWith("/")) {
    if (parts[0] !== "mnt" || parts[1] !== "archil")
      throw new DomainError(
        "INVALID_ARGUMENT",
        `checkoutPaths entry ${JSON.stringify(abbreviate(raw))} must be under ${WORKSPACE_ROOT}.`,
      );
    rest = parts.slice(2);
  } else {
    rest = parts;
  }
  const segments: string[] = [];
  for (const segment of rest) {
    if (segment === "..") {
      if (segments.length === 0)
        throw new DomainError(
          "INVALID_ARGUMENT",
          `checkoutPaths entry ${JSON.stringify(abbreviate(raw))} climbs above ${WORKSPACE_ROOT}.`,
        );
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  return segments;
}

function normalizeKnownPath(path: string): string | undefined {
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return undefined;
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  return segments.join("/");
}

function isPrefix(prefix: readonly string[], path: readonly string[]): boolean {
  return prefix.length < path.length && prefix.every((segment, index) => path[index] === segment);
}

function abbreviate(value: string): string {
  return value.length > 200 ? `${value.slice(0, 200)}…` : value;
}

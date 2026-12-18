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
import type { ExecutionStatus } from "./execution-manager.js";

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
  /** The entry as the caller spelled it, abbreviated past 200 characters, for messages. */
  requested: string;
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
    paths.push({ absolute: `${WORKSPACE_ROOT}/${relative}`, relative, segments, requested: abbreviate(entry) });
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
 * Whether one of two workspace paths contains the other or they are equal.
 *
 * @param a - Absolute path under /mnt/archil
 * @param b - Absolute path under /mnt/archil
 * @returns True when either path is the other or beneath it
 */
export function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * An execution that holds a checkout overlapping some requested paths, in
 * the terms an agent can act on.
 */
export interface CheckoutHolder {
  executionId: string;
  label?: string;
  status: ExecutionStatus;
  /** Whole seconds in its current status: since it started while starting or running, since it ended once ended. */
  runningSeconds: number;
  /** Started through this server instance; the only ownership the server can claim. */
  own: boolean;
}

/**
 * Who holds checkouts overlapping some paths: the executions this server can
 * name, and how many other clients hold one it cannot map to an execution.
 * Both empty means the holder could not be identified.
 */
export interface HolderReport {
  holders: CheckoutHolder[];
  otherClients: number;
}

/** Agent-facing wording of a {@link HolderReport}. */
export interface RenderedHolders {
  /** Who holds the checkout, as the object of "held by …"; never empty. */
  text: string;
  /**
   * What to do about holders started through this server, starting with a
   * space, or empty: stop a running one with terminate_process only if it is
   * no longer needed, and wait for an ended or unknown one whose cleanup is
   * still being confirmed, which no stop can hurry.
   */
  terminate: string;
}

/**
 * Word a holder report for an error message: each named holder as
 * `<id> "<label>" (<status> for <n> s; started through this server)` up to
 * `limit`, then "and N more", then the clients the server cannot map as
 * "another client" or "N other clients". Raw client and inode IDs never
 * appear.
 *
 * @param report - Holders from {@link ExecutionManager.describeHolders} or an empty report when none is available
 * @param limit - Most holders named; the rest are counted
 * @returns The holder text and the terminate clause
 */
export function renderHolders(report: HolderReport, limit: number): RenderedHolders {
  const shown = report.holders.slice(0, Math.max(0, limit));
  const parts = shown.map(holderPhrase);
  const hidden = report.holders.length - shown.length;
  if (hidden > 0) parts.push(`${hidden} more execution${hidden === 1 ? "" : "s"}`);
  if (report.otherClients === 1) parts.push("another client");
  else if (report.otherClients > 1) parts.push(`${report.otherClients} other clients`);
  const text = parts.length === 0 ? "another client" : joinAnd(parts);
  const own = report.holders.filter((holder) => holder.own);
  const live = own.filter((holder) => holder.status === "starting" || holder.status === "running");
  const settling = own.filter((holder) => holder.status !== "starting" && holder.status !== "running");
  let terminate = "";
  if (live.length > 0)
    terminate += ` If you no longer need ${idList(live)}, stop ${live.length === 1 ? "it" : "them"} with terminate_process.`;
  if (settling.length > 0)
    terminate += ` For ${idList(settling)}, wait; ${settling.length === 1 ? "its" : "their"} cleanup is still being confirmed.`;
  return { text, terminate };
}

/** Most UTF-8 bytes of requested paths one start error names before it counts the rest. */
const REQUESTED_PATHS_BYTES = 240;

/**
 * Requested checkout paths as a start error names them: each as the caller
 * spelled it, JSON-quoted, while they fit {@link REQUESTED_PATHS_BYTES}
 * (always the first), then a count of the rest. Sixteen paths of up to 200
 * characters each, which a call may name, would otherwise push the holders
 * and the recovery past the 900-byte error bound. Only a first path that
 * alone exceeds the budget is cut, and it ends in `…` so the cut shows; 200
 * characters of CJK text are 600 bytes.
 *
 * @param spelled - The paths as the caller spelled them, in order
 * @returns The named paths joined with commas, and `and N more path(s)` when some are left out; never over the budget
 */
export function requestedPathsText(spelled: readonly string[]): string {
  const shown: string[] = [];
  let bytes = 0;
  for (const path of spelled) {
    const quoted = JSON.stringify(path);
    const next = bytes + (shown.length === 0 ? 0 : 2) + Buffer.byteLength(quoted, "utf8");
    if (shown.length === 0 && next > REQUESTED_PATHS_BYTES) {
      shown.push(quotedWithin(path, REQUESTED_PATHS_BYTES));
      break;
    }
    if (next > REQUESTED_PATHS_BYTES) break;
    shown.push(quoted);
    bytes = next;
  }
  const rest = spelled.length - shown.length;
  return rest === 0 ? shown.join(", ") : `${shown.join(", ")} and ${rest} more path${rest === 1 ? "" : "s"}`;
}

/**
 * A path JSON-quoted and cut at a character boundary so the quoted form,
 * with its closing `…`, fits a byte budget.
 *
 * @param path - The path as the caller spelled it
 * @param budget - Most UTF-8 bytes of the result
 * @returns The quoted path, cut and marked with `…` inside the quotes
 */
function quotedWithin(path: string, budget: number): string {
  // Two quotes and the three-byte ellipsis.
  let room = budget - 5;
  let kept = "";
  for (const character of path) {
    const size = Buffer.byteLength(JSON.stringify(character).slice(1, -1), "utf8");
    if (size > room) break;
    kept += character;
    room -= size;
  }
  return JSON.stringify(`${kept}…`);
}

function holderPhrase(holder: CheckoutHolder): string {
  const label = holder.label === undefined ? "" : ` "${holder.label}"`;
  const notes = [`${holder.status} for ${holder.runningSeconds} s`];
  if (holder.status === "exited" || holder.status === "failedToStart") notes[0] += ", cleanup not yet confirmed";
  if (holder.status === "unknown") notes[0] += ", outcome unknown";
  if (holder.own) notes.push("started through this server");
  return `${holder.executionId}${label} (${notes.join("; ")})`;
}

function idList(holders: readonly CheckoutHolder[]): string {
  const ids = holders.map((holder) => holder.executionId);
  return ids.length > 3 ? `${ids.slice(0, 3).join(", ")} and the others` : joinAnd(ids);
}

function joinAnd(parts: readonly string[]): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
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

/**
 * Whether a listed delegation is the disk root's. Every writing mount takes
 * this delegation implicitly and it blocks nothing beneath it, while the
 * mount root can never be a checkout path, so no holder report counts it as
 * holding a checkout: not attribution by path, not a conflict's holders and
 * not another client.
 *
 * @param path - Best-effort path reported by `listDelegations`
 * @returns True when the path resolves to /mnt/archil itself
 */
export function isDiskRootDelegation(path: string | undefined): boolean {
  return delegationWorkspacePath(path) === WORKSPACE_ROOT;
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

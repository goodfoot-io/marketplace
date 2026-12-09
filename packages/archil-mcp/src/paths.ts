/**
 * One path policy for the native file tools (docs/results.md).
 *
 * Relative paths resolve from /mnt/archil; absolute paths must be /mnt/archil
 * or a slash-delimited descendant. `.` segments and repeated slashes collapse;
 * a `..` that would climb above the root is rejected before anything else.
 * There is no URL decoding, shell expansion or symlink resolution: the result
 * is a disk object key.
 *
 * @summary Workspace path policy that maps tool paths to /mnt/archil object keys
 */

import { WORKSPACE_ROOT } from "./config.js";
import { DomainError } from "./errors.js";

export interface WorkspacePath {
  /** Normalized absolute guest path, beginning with /mnt/archil. */
  absolute: string;
  /** Object key relative to the disk root; empty for the root itself. */
  key: string;
  /** Path segments below the root. */
  segments: readonly string[];
}

/**
 * Normalize a caller-supplied path into an absolute guest path, an object key
 * and its segments.
 *
 * @param raw - Relative path (resolved from /mnt/archil) or absolute path under /mnt/archil
 * @returns The normalized path with `.` segments and repeated slashes collapsed
 * @throws {DomainError} INVALID_ARGUMENT when the path contains a NUL character; UNSUPPORTED_PATH when it is absolute outside /mnt/archil or a `..` climbs above the root
 */
export function resolveWorkspacePath(raw: string): WorkspacePath {
  if (raw.includes("\0")) throw new DomainError("INVALID_ARGUMENT", "Paths must not contain NUL characters.");
  let rest: string;
  if (raw.startsWith("/")) {
    if (raw !== WORKSPACE_ROOT && !raw.startsWith(`${WORKSPACE_ROOT}/`)) throw unsupported(raw);
    rest = raw.slice(WORKSPACE_ROOT.length);
  } else {
    rest = raw;
  }
  const segments: string[] = [];
  for (const segment of rest.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) throw unsupported(raw);
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  const key = segments.join("/");
  return { absolute: key === "" ? WORKSPACE_ROOT : `${WORKSPACE_ROOT}/${key}`, key, segments };
}

/**
 * Rebuild the absolute guest path for an object key.
 *
 * @param key - Object key relative to the disk root; trailing slashes (directory markers) are ignored
 * @returns The /mnt/archil path, or the root itself for an empty key
 */
export function absoluteFromKey(key: string): string {
  const trimmed = key.replace(/\/+$/u, "");
  return trimmed === "" ? WORKSPACE_ROOT : `${WORKSPACE_ROOT}/${trimmed}`;
}

/**
 * Whether the path is in the provider's reserved namespace: `.archil` directly
 * under the disk root. Archil accepts `.archil` as an ordinary name deeper down.
 *
 * @param path - Resolved workspace path to classify
 * @returns True when the first segment is `.archil`
 */
export function isReserved(path: WorkspacePath): boolean {
  return path.segments[0] === ".archil";
}

function unsupported(raw: string): DomainError {
  return new DomainError(
    "UNSUPPORTED_PATH",
    `Native file tools support only /mnt/archil and its descendants. ${JSON.stringify(truncate(raw))} is outside that workspace.`,
    {
      recovery: "Use a shared-workspace path, or run an ordinary shell command to inspect an execution-local file.",
    },
  );
}

function truncate(value: string): string {
  return value.length > 200 ? `${value.slice(0, 200)}…` : value;
}

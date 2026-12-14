/**
 * Domain errors: every tool failure carries a code, a message and recovery guidance.
 * Credential-shaped text is redacted before it can reach clients or logs.
 *
 * @summary Domain error codes, the DomainError class and credential redaction
 */

export type ErrorCode =
  | "INVALID_ARGUMENT"
  | "INVALID_PATTERN"
  | "INVALID_ENCODING"
  | "UNSUPPORTED_PATH"
  | "RESERVED_PATH"
  | "IS_DIRECTORY"
  | "NOT_FOUND"
  | "NOT_DIRECTORY"
  | "UNSUPPORTED_FILE_TYPE"
  | "FILE_TOO_LARGE"
  | "FILE_CHANGED"
  | "EDIT_NO_MATCH"
  | "EDIT_AMBIGUOUS"
  | "EXECUTION_NOT_FOUND"
  | "STALE_HANDLE"
  | "OPERATION_CONFLICT"
  | "WRITE_CONFLICT"
  | "CURSOR_INVALID"
  | "CURSOR_EXPIRED"
  | "STDIN_UNAVAILABLE"
  | "STDIN_CLOSED"
  | "TERMINAL_EOF_UNSUPPORTED"
  | "CAPACITY_EXCEEDED"
  | "RESOURCE_UNAVAILABLE"
  | "PROVIDER_REJECTED"
  | "DELEGATION_CONFLICT"
  | "FILE_OPERATION_TIMEOUT"
  | "OUTCOME_UNKNOWN";

/** Default recovery advice for each error code; a raising site may replace it. */
export const DEFAULT_RECOVERY: Readonly<Record<ErrorCode, string>> = Object.freeze({
  INVALID_ARGUMENT: "Correct the arguments and call again. Nothing was changed.",
  INVALID_PATTERN: "Use *, **, ?, character classes and brace alternatives only.",
  INVALID_ENCODING: "Request or supply the content with encoding base64.",
  UNSUPPORTED_PATH: "Use a path within /mnt/archil, or run a shell command to reach an execution-local path.",
  RESERVED_PATH: "Choose a path outside the reserved .archil namespace.",
  IS_DIRECTORY: "Address a file path, or use list_files for a directory.",
  NOT_FOUND: "Check the path with list_files or glob.",
  NOT_DIRECTORY: "Address a directory path, or use read_file or stat_file for a file.",
  UNSUPPORTED_FILE_TYPE: "Run a shell command to inspect symlinks and special files.",
  FILE_TOO_LARGE: "Use a shell command to read or produce a selected excerpt.",
  FILE_CHANGED: "Read the file again and redo the edit against its current content. Nothing was written.",
  EDIT_NO_MATCH:
    "Read the lines around the reported position and copy oldText exactly, including whitespace and line endings. Nothing was written.",
  EDIT_AMBIGUOUS:
    "Add surrounding lines to oldText so it matches once, or set replaceAll to change every occurrence. Nothing was written.",
  EXECUTION_NOT_FOUND: "Use list_processes to find retained executions. Do not restart the command automatically.",
  STALE_HANDLE: "This handle belongs to a different server instance. Use list_processes on this instance.",
  OPERATION_CONFLICT: "Use a new operationId for different execution arguments.",
  WRITE_CONFLICT: "Use a new writeId for different input.",
  CURSOR_INVALID: "Use a cursor returned for this execution by this server instance.",
  CURSOR_EXPIRED: "Continue from the restart cursor; earlier output is no longer retained.",
  STDIN_UNAVAILABLE: "Start the command with stdin or terminal set to true to send input.",
  STDIN_CLOSED: "Standard input is closed; observe the execution with read_process.",
  TERMINAL_EOF_UNSUPPORTED: "Send the program's own terminal control characters, or use terminate_process.",
  CAPACITY_EXCEEDED: "Wait for an active execution to finish, then retry.",
  RESOURCE_UNAVAILABLE: "Check the account, region, image and requested size, then retry.",
  PROVIDER_REJECTED: "Check the account permissions, region, image and requested size.",
  DELEGATION_CONFLICT:
    "A mounted client holds a delegation on this path. Retry after that command releases it, or use a shell command in the execution that holds it.",
  FILE_OPERATION_TIMEOUT:
    "Nothing was changed. Retry the call, narrow the path or pattern, or continue with the continuation token if one was returned.",
  OUTCOME_UNKNOWN: "Inspect the current state before retrying; do not assume the mutation was or was not applied.",
});

export class DomainError extends Error {
  override readonly name = "DomainError";
  readonly recovery: string;
  readonly context: Record<string, unknown>;

  constructor(
    readonly code: ErrorCode,
    message: string,
    options: { recovery?: string; context?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.recovery = options.recovery ?? DEFAULT_RECOVERY[code];
    this.context = options.context ?? {};
  }

  result(): Record<string, unknown> {
    return {
      resultKind: "error",
      ...this.context,
      error: { code: this.code, message: this.message, recovery: this.recovery },
    };
  }
}

/**
 * Remove anything that looks like a credential from text bound for clients or logs.
 *
 * @param text - Arbitrary message text that may embed API keys, bearer tokens or Archil tokens
 * @returns The text with each matched secret replaced by a `<redacted>` marker
 */
export function sanitize(text: string): string {
  return text
    .replace(/key-[A-Za-z0-9_-]{8,}/gu, "key-<redacted>")
    .replace(/(authorization:\s*bearer\s+)\S+/giu, "$1<redacted>")
    .replace(/archil\.token\.\S+/gu, "archil.token.<redacted>");
}

/**
 * Extract a sanitized message from an unknown thrown value.
 *
 * @param error - Caught value; an Error contributes its message, anything else is stringified
 * @returns The message with credentials redacted by {@link sanitize}
 */
export function errorMessage(error: unknown): string {
  return sanitize(error instanceof Error ? error.message : String(error));
}

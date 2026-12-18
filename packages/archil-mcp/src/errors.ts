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
  | "SYMLINK_NOT_FOLLOWED"
  | "FILE_TOO_LARGE"
  | "FILE_CHANGED"
  | "EDIT_NO_MATCH"
  | "EDIT_AMBIGUOUS"
  | "EXECUTION_NOT_FOUND"
  | "EXECUTION_AMBIGUOUS"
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
  | "WRITE_NOT_APPLIED"
  | "OUTCOME_UNKNOWN";

/** Default recovery advice for each error code; a raising site may replace it. */
export const DEFAULT_RECOVERY: Readonly<Record<ErrorCode, string>> = Object.freeze({
  INVALID_ARGUMENT: "Correct the arguments and call again.",
  INVALID_PATTERN: "Use *, **, ?, character classes and brace alternatives only.",
  INVALID_ENCODING: "Request or supply the content with encoding base64.",
  UNSUPPORTED_PATH: "Use a /mnt/archil path, or a shell command for an execution-local path.",
  RESERVED_PATH: "Choose another path.",
  IS_DIRECTORY: "Address a file path, or use list_files for a directory.",
  NOT_FOUND: "Check the path with list_files or glob.",
  NOT_DIRECTORY: "Use read_file or stat_file for the file, or list its parent.",
  UNSUPPORTED_FILE_TYPE: "Use the link's target path, or run readlink or cat in exec_command.",
  SYMLINK_NOT_FOLLOWED: "Use the path the link points to; run readlink in exec_command to learn it.",
  FILE_TOO_LARGE: "Use a shell command to read or produce a selected excerpt.",
  FILE_CHANGED: "Read the file again and redo the change against its current content.",
  EDIT_NO_MATCH: "Copy oldText exactly from the file, including whitespace and line endings.",
  EDIT_AMBIGUOUS: "Make oldText match once, or set replaceAll.",
  EXECUTION_NOT_FOUND: "Use list_processes; do not restart the command automatically.",
  EXECUTION_AMBIGUOUS: "Use a longer ID suffix or the full executionId from the candidates, or list_processes.",
  STALE_HANDLE: "Use list_processes on this instance.",
  OPERATION_CONFLICT: "Use a new operationId.",
  WRITE_CONFLICT: "Use a new writeId.",
  CURSOR_INVALID: "Use a cursor from a previous response.",
  CURSOR_EXPIRED: "Continue from the restart cursor.",
  STDIN_UNAVAILABLE: "Start the command with stdin or terminal set to true.",
  STDIN_CLOSED: "Observe the execution with read_process.",
  TERMINAL_EOF_UNSUPPORTED: "Send the program's control characters, or use terminate_process.",
  CAPACITY_EXCEEDED:
    "Use list_processes to see every execution. If you no longer need a running execution started through this server, stop it with terminate_process; an ended one, or one whose outcome is unknown, frees its slot by itself. Retry once a slot is free.",
  RESOURCE_UNAVAILABLE: "Check the account, region, image and requested size, then retry.",
  PROVIDER_REJECTED: "Check the account permissions, region, image and requested size.",
  DELEGATION_CONFLICT:
    "Retry after the holder finishes, pass a longer checkoutWaitSeconds, or use paths outside its checkout.",
  FILE_OPERATION_TIMEOUT: "Retry, narrow the request, or use the returned continuation token.",
  WRITE_NOT_APPLIED: "Nothing was written: retry the call after waitSeconds.",
  OUTCOME_UNKNOWN: "Inspect the current state before retrying.",
});

/** Longest error message, recovery or context string sent to a client, in UTF-8 bytes. */
export const ERROR_DETAIL_BYTES = 900;
const TRUNCATION_MARKER = "… (truncated)";

export class DomainError extends Error {
  override readonly name = "DomainError";
  readonly recovery: string;
  readonly context: Record<string, unknown>;

  constructor(
    readonly code: ErrorCode,
    message: string,
    options: { recovery?: string; context?: Record<string, unknown> } = {},
  ) {
    super(boundErrorDetail(message));
    this.recovery = boundErrorDetail(options.recovery ?? DEFAULT_RECOVERY[code]);
    this.context = boundContext(options.context ?? {});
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
 * Redact credentials and bound an error detail to a small UTF-8 byte budget so
 * one provider or SDK message cannot dominate a tool response.
 *
 * @param text - Error message, recovery advice or context string
 * @param maxBytes - Largest UTF-8 length to return, including the truncation marker
 * @returns Sanitized text, cut at a character boundary with a clear marker when too long
 */
export function boundErrorDetail(text: string, maxBytes = ERROR_DETAIL_BYTES): string {
  const clean = sanitize(text);
  if (Buffer.byteLength(clean, "utf8") <= maxBytes) return clean;
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, "utf8");
  if (maxBytes <= markerBytes) return "";
  const budget = maxBytes - markerBytes;
  let used = 0;
  let kept = "";
  for (const character of clean) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (used + bytes > budget) break;
    kept += character;
    used += bytes;
  }
  return `${kept}${TRUNCATION_MARKER}`;
}

function boundContext(context: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(context).map(([key, value]) => [key, boundContextValue(value)]));
}

function boundContextValue(value: unknown): unknown {
  if (typeof value === "string") return boundErrorDetail(value);
  if (Array.isArray(value)) return value.map(boundContextValue);
  if (typeof value === "object" && value !== null) return boundContext(value as Record<string, unknown>);
  return value;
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

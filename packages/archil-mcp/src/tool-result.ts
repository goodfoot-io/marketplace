/**
 * Turns a structured tool result into the MCP `CallToolResult` a client
 * receives: one plain-text content block, rendered by response-text.ts and
 * held to two bounds. The configured result byte budget replaces an
 * oversized result with `RESOURCE_UNAVAILABLE`, and so does the outgoing
 * stdio message bound, measured on the serialized response. A thrown error
 * becomes the result of the documented error contract, never a protocol error.
 *
 * @summary Plain-text CallToolResult rendering with the result and message bounds
 */

import type { CallToolResult } from "@modelcontextprotocol/server";
import { DomainError, errorMessage } from "./errors.js";
import { type ArgumentGuide, type ArgumentIssue, declaredRecovery } from "./invalid-arguments.js";
import { renderResult } from "./response-text.js";
import { textBytes } from "./result-budget.js";

/** The two bounds every rendered result is held to. */
export interface ToolResultLimits {
  /** Largest rendered plain-text result accepted, in UTF-8 bytes. */
  resultBytes: number;
  /** Largest serialized JSON-RPC response accepted, in bytes. */
  outgoingMessageBytes: number;
}

/** Room for the JSON-RPC envelope around a tool result: jsonrpc, id and result keys. */
const ENVELOPE_BYTES = 1024;

/**
 * Render a structured result as the plain-text `CallToolResult` sent to the
 * client, replacing it with `RESOURCE_UNAVAILABLE` when it exceeds either bound.
 *
 * @param result - Structured tool result or error result
 * @param isError - Whether `result` is already an error result
 * @param limits - The result byte budget and the outgoing message bound
 * @returns The client-facing result, and the error code it carries, or null when it is not an error
 */
export function toCallToolResult(
  result: Record<string, unknown>,
  isError: boolean,
  limits: ToolResultLimits,
): { result: CallToolResult; code: string | null } {
  let rendered = result;
  let failed = isError;
  let text = renderResult(rendered);
  if (textBytes(text) > limits.resultBytes) {
    failed = true;
    rendered = new DomainError(
      "RESOURCE_UNAVAILABLE",
      `The result would exceed the configured ${limits.resultBytes}-byte result limit.`,
      { recovery: "Raise resultBytes for the client's result budget, or request less data." },
    ).result();
    text = renderResult(rendered);
  }
  // Bound the whole serialized response carrying the plain-text content block.
  // A UTF-16 unit is at most three UTF-8 bytes and may escape to twice that:
  // a small result is far under the bound without being serialized again to measure it.
  if (
    text.length * 9 + ENVELOPE_BYTES > limits.outgoingMessageBytes &&
    serializedBytes(text) > limits.outgoingMessageBytes
  ) {
    failed = true;
    rendered = new DomainError("RESOURCE_UNAVAILABLE", "The response would exceed the 16 MiB stdio message limit.", {
      recovery: "Request less output, or read the content in smaller pieces with a shell command.",
    }).result();
    text = renderResult(rendered);
  }
  return {
    result: {
      content: [{ type: "text" as const, text }],
      ...(failed ? { isError: true } : {}),
    },
    code: failed ? String((rendered.error as { code?: unknown } | undefined)?.code ?? "") : null,
  };
}

/**
 * Bytes of the JSON-RPC response that will carry this plain-text result.
 *
 * @param text - Text content of the result
 * @returns UTF-8 size of the content block plus a fixed allowance for the JSON-RPC envelope
 */
function serializedBytes(text: string): number {
  const body = JSON.stringify({ content: [{ type: "text", text }] });
  return Buffer.byteLength(body, "utf8") + ENVELOPE_BYTES;
}

/**
 * The error result for anything a tool handler throws: a `DomainError` keeps
 * its code, an argument validation failure becomes `INVALID_ARGUMENT`, and
 * anything else becomes `OUTCOME_UNKNOWN`. With the called tool's guide, an
 * argument failure names the accepted keys, the nearest key for each unknown
 * one and an example call; without one it lists the first issues as they are.
 * Either way, advice a schema refinement attaches to an issue in
 * `params.recovery`, such as where PATH belongs, leads the recovery.
 *
 * @param error - The thrown value
 * @param guide - The called tool's argument guide; omitted for internal re-parses
 * @returns A structured error result under the documented error contract
 */
export function toErrorResult(error: unknown, guide?: ArgumentGuide): Record<string, unknown> {
  if (error instanceof DomainError) return error.result();
  if (isZodError(error)) {
    if (guide === undefined) {
      const recovery = declaredRecovery(error.issues);
      return new DomainError(
        "INVALID_ARGUMENT",
        formatIssues(error.issues),
        recovery === undefined ? {} : { recovery },
      ).result();
    }
    const { message, recovery } = guide(error.issues);
    return new DomainError("INVALID_ARGUMENT", message, { recovery }).result();
  }
  return new DomainError("OUTCOME_UNKNOWN", `The request failed unexpectedly: ${errorMessage(error)}`).result();
}

interface ZodLikeError {
  issues: readonly ArgumentIssue[];
}

function isZodError(error: unknown): error is ZodLikeError {
  return (
    typeof error === "object" &&
    error !== null &&
    "issues" in error &&
    Array.isArray((error as { issues: unknown }).issues)
  );
}

function formatIssues(issues: ZodLikeError["issues"]): string {
  return issues
    .slice(0, 5)
    .map((issue) => (issue.path.length > 0 ? `${issue.path.map(String).join(".")}: ${issue.message}` : issue.message))
    .join("; ");
}

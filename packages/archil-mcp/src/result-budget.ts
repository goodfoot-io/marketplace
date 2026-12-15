/**
 * Byte accounting for model-visible plain-text tool results.
 *
 * Codex renders the MCP `content` text blocks directly when no
 * `structuredContent` is present, so the configured result budget applies to
 * the rendered plain-text payload exactly as the model receives it.
 *
 * @summary Plain-text result byte accounting for tool budgets
 */
import { renderResult } from "./response-text.js";

/**
 * Measure the UTF-8 byte length of one plain-text fragment.
 *
 * @param text - Text fragment
 * @returns Number of UTF-8 bytes
 */
export function textBytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * Measure the UTF-8 byte length of the rendered plain-text tool result.
 *
 * @param result - Internal structured result object
 * @returns Number of bytes in the model-visible result text
 */
export function resultBytes(result: Record<string, unknown>): number {
  return textBytes(renderResult(result));
}

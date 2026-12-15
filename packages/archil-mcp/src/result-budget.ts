/**
 * Serialized result budgets.
 *
 * Codex serializes a tool's `structuredContent` as compact JSON, prepends its
 * `Wall time`/`Output` header, and truncates any function result over its
 * model truncation policy (10,000 tokens with a 20% serialization allowance,
 * about 48,000 bytes). A server that stays within a smaller structuredContent
 * byte budget keeps every result below that cut, so no result data is lost.
 *
 * @summary UTF-8 JSON size measurement shared by tool pagination and the server result guard
 */

/**
 * UTF-8 bytes of the compact JSON form of `value`.
 *
 * @param value - Value that will be serialized as structuredContent
 * @returns Compact JSON length in bytes, or 0 when the value has no JSON form
 */
export function jsonBytes(value: unknown): number {
  const text = JSON.stringify(value);
  return text === undefined ? 0 : Buffer.byteLength(text, "utf8");
}

/**
 * UTF-8 bytes `text` adds inside a JSON string, escapes included.
 *
 * @param text - Text that will be placed in a JSON string value
 * @returns Length of its JSON string form without the surrounding quotes
 */
export function escapedJsonBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), "utf8") - 2;
}

/**
 * UTF-8 bytes of the JSON string form of one Unicode code point.
 *
 * @param character - One code point from iterating a string with `for...of`
 * @returns Length of its JSON string form without the surrounding quotes
 */
export function escapedCharacterBytes(character: string): number {
  return escapedJsonBytes(character);
}

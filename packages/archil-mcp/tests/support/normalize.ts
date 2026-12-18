/**
 * Masks the values that differ between two runs of the same build, so two
 * rendered results can be compared as text: execution IDs, server-generated
 * operation IDs, elapsed, waited and quiet seconds in status phrases, and
 * cursor tokens.
 *
 * @summary Run-to-run noise masking for comparing rendered tool results
 */

/**
 * Replace the values that differ between two runs of the same build:
 * execution IDs become `exe-#<n>` numbered by first appearance across all
 * lines, server-generated operation IDs become `op-<generated>`, elapsed,
 * waited and quiet seconds in status phrases become `<s>`,
 * and cursor values (`cursor=` on the handle line, `restartCursor:` in error
 * context) become `<cursor>`.
 *
 * @param lines - Rendered text, in order
 * @returns The lines with only those values replaced
 */
export function normalizeNoise(lines: readonly string[]): string[] {
  const ids = new Map<string, string>();
  return lines.map((line) =>
    line
      .replace(/exe-0123456789ab-[0-9a-f]{16}/gu, (id) => {
        const known = ids.get(id);
        if (known !== undefined) return known;
        const label = `exe-#${ids.size + 1}`;
        ids.set(id, label);
        return label;
      })
      .replace(/\bop-[0-9a-f]{16}\b/gu, "op-<generated>")
      .replace(/\b(in|for|after|waited) \d+(?:\.\d+)?s\b/gu, "$1 <s>")
      .replace(/(cursor=|restartCursor: )[^\s"\\]+/gu, "$1<cursor>"),
  );
}

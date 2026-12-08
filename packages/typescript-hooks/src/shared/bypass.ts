// Build pattern strings dynamically to avoid self-matching.
const DISABLE = "disable";
const IGNORE = "ignore";
const AS = "as";
const ANY = "any";
const TS = "ts";

interface BypassPattern {
  pattern: RegExp;
  description: string;
  key?: (match: RegExpMatchArray) => string;
}

type CommentKind = "line" | "block";
type SelectorKey = (text: string) => string;

function suppression(
  kind: CommentKind,
  directive: string,
  description: string,
  selectorKey: SelectorKey = () => "",
): BypassPattern {
  const pattern =
    kind === "line"
      ? new RegExp(String.raw`//[^\S\r\n\u2028\u2029]*(${directive})(?=\s|$)([^\r\n\u2028\u2029]*)`, "g")
      : new RegExp(String.raw`/\*\s*(${directive})(?=\s|\*/|$)([\s\S]*?)(?:\*/|$)`, "g");
  return { pattern, description, key: (match) => `${match[1]}:${selectorKey(match[2])}` };
}

function ruleList(text: string, separator: string | RegExp): string {
  const [selectors] = text.split(/(?:^|\s)-{2,}(?=\s|$)/, 1);
  return [
    ...new Set(
      selectors
        .split(separator)
        .map((rule) => rule.trim())
        .filter(Boolean),
    ),
  ]
    .sort()
    .join(",");
}

const disableForms = `${DISABLE}(?:-next-line|-line)?`;
const biomeForms = `biome-${IGNORE}(?:-all|-start|-end)?`;
const kinds = ["line", "block"] as const;
const bypassPatterns: ReadonlyArray<BypassPattern> = [
  ...kinds.flatMap((kind) => [
    suppression(
      kind,
      `eslint-${disableForms}`,
      `ESLint ${kind === "block" ? "block " : ""}${DISABLE} comment`,
      (text) => ruleList(text, ","),
    ),
    suppression(kind, `oxlint-${disableForms}`, `Oxlint ${DISABLE} comment`, (text) => ruleList(text, ",")),
    suppression(kind, biomeForms, "Biome suppress comment", (text) =>
      text.split(":", 1)[0].trim().replace(/\s+/g, " "),
    ),
    suppression(kind, `(?:oxfmt|prettier)-${IGNORE}`, "Oxfmt ignore comment"),
  ]),
  suppression("line", `deno-lint-${IGNORE}(?:-file)?`, "Deno lint ignore comment", (text) => ruleList(text, /\s+/)),
  ...[IGNORE, "expect-error", "nocheck"].map((directive) => ({
    pattern: new RegExp(String.raw`//\s*@${TS}-${directive}\b`, "g"),
    description: `TypeScript @${TS}-${directive} comment`,
  })),
  {
    pattern: new RegExp(String.raw`\b${AS}\s+${ANY}\b`, "g"),
    description: `TypeScript '${AS} ${ANY}' type casting`,
  },
];

/**
 * Guidance message shown when denying an operation.
 */
export const GUIDANCE_MESSAGE = `Instead of bypassing rules, please:
- Fix the underlying type, lint, or formatting issue
- Refactor the code to be type-safe
- Use more specific types instead of '${ANY}'
- Configure tool rules in project configuration files if needed`;

// Compare counts for each directive and rule selection. A retained suppression cannot hide another occurrence,
// and broadening the selected rules is a new suppression. Reasons alone do not change the suppression.
export function findBypassViolations(oldContent: string, newContent: string): string[] {
  const violations = new Set<string>();
  for (const { pattern, description, key = (match: RegExpMatchArray) => match[0] } of bypassPatterns) {
    const remaining = new Map<string, number>();
    for (const match of oldContent.matchAll(pattern)) {
      const id = key(match);
      remaining.set(id, (remaining.get(id) ?? 0) + 1);
    }
    for (const match of newContent.matchAll(pattern)) {
      const id = key(match);
      const count = remaining.get(id) ?? 0;
      if (!count) {
        violations.add(description);
        break;
      }
      remaining.set(id, count - 1);
    }
  }
  return [...violations];
}

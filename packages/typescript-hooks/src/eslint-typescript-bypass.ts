/**
 * PreToolUse hook: JavaScript and TypeScript rule bypass prevention.
 *
 * Prevents prohibited bypass patterns from being added to JS/TS files.
 *
 * @see https://code.claude.com/docs/en/hooks#pretooluse
 */

import {
  forEachContent,
  getFilePath,
  isJsTsFile,
  preToolUseHook,
  preToolUseOutput,
} from "@goodfoot/agent-hooks/claude-code";

import { GUIDANCE_MESSAGE, findBypassViolations } from "./shared/bypass.js";

export default preToolUseHook({ matcher: "Write|Edit|MultiEdit", timeout: 10000 }, (input, { logger }) => {
  const filePath = getFilePath(input);

  // Skip if no file path or not a JS/TS file
  if (!filePath || !isJsTsFile(filePath)) {
    logger.debug("Skipping non-JS/TS file", { filePath });
    return preToolUseOutput({
      hookSpecificOutput: {
        permissionDecision: "allow",
        permissionDecisionReason: "No content to check",
      },
    });
  }

  logger.debug("Checking file for bypass patterns", { filePath });

  const violations = new Set<string>();
  forEachContent(input, ({ oldContent, newContent }) => {
    for (const violation of findBypassViolations(oldContent ?? "", newContent)) violations.add(violation);
    return true;
  });

  // If no violations, allow the operation
  if (violations.size === 0) {
    logger.debug("No violations found");
    return preToolUseOutput({
      hookSpecificOutput: {
        permissionDecision: "allow",
        permissionDecisionReason: "No rule bypasses detected",
      },
    });
  }

  // Build denial message
  const violationList = [...violations].map((v) => `- ${v}`).join("\n");
  const reason = `The following rule bypasses are not allowed:\n${violationList}\n\n${GUIDANCE_MESSAGE}`;

  logger.info("Denying operation due to bypass patterns", { violations: [...violations] });

  return preToolUseOutput({
    systemMessage: "Rule bypass prevention: Fix the underlying issue instead of using bypass comments or type casts.",
    hookSpecificOutput: {
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  });
});

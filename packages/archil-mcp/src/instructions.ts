/**
 * The instructions the server sends at initialization: the built-in text that
 * explains the tools, followed by the `instructions` config setting when one is
 * set. Claude Code adds them to the session context next to the tool names.
 *
 * @summary Built-in and configured server instructions
 */

import { contractVersion } from "./contract-version.js";

/**
 * Built-in server instructions: only the rules agents get wrong, the pointer
 * to the bundled skill, and the contract version. Clients that search their
 * tools match against these words, so the ones a search would use come first.
 * Kept within half of the 4,096 characters Claude Code accepts, leaving the
 * other half to the configured text.
 */
export const SERVER_INSTRUCTIONS = [
  "Shell and files on a remote Archil disk: run commands (Bash) in a cloud sandbox, and read, write, edit, list and search files at /mnt/archil.",
  'Each exec_command starts with a cold file cache, so batch related steps. Set waitSeconds (up to 50) for commands that finish soon. A client with MCP tasks gets a task for a command still running; cancelling the task stops it. Otherwise follow it with read_process until: "exit".',
  "Set operationId on any command that changes state or runs long. After a lost reply, look it up with list_processes operationId before re-running; reuse operationId, write_stdin's writeId and cursors exactly.",
  "checkoutPaths takes an exclusive write lock across sandboxes (other writers get EROFS or DELEGATION_CONFLICT), waiting checkoutWaitSeconds (default 5), and serves file opens locally: give file-heavy commands (tests, builds, find) the narrowest subtrees they read. flock only excludes within one command. Publish shared results by writing a temp file on the disk and renaming it.",
  "Prefer read_file, grep, glob, list_files and stat_file to cat, grep -r, ls and find: they start no compute, and their relative paths resolve from /mnt/archil.",
  "Delete with delete_files, not rm -rf.",
  'Watch a running command\'s redirected log with read_file from: "end", and grep it for failures, rather than sleep N; tail in exec_command.',
  // The skill URI is written out because only serve.ts loads skills.ts; tests/operating-rules.test.ts pins it to BUNDLED_SKILL_URI.
  `Manual: skill://archil-mcp/SKILL.md. Contract ${contractVersion()}.`,
].join(" ");

/** Separates the built-in text from the configured text. */
const SEPARATOR = "\n\n";

/**
 * The instructions to send: the built-in text, then the configured text after a blank line.
 *
 * @param configured - The `instructions` setting, already validated; undefined when unset
 * @returns The built-in text alone, or the built-in text followed by the configured text
 */
export function composeInstructions(configured: string | undefined): string {
  return configured === undefined ? SERVER_INSTRUCTIONS : `${SERVER_INSTRUCTIONS}${SEPARATOR}${configured}`;
}

/** The most instruction characters Claude Code accepts; it may cut the rest. */
export const CLIENT_INSTRUCTION_LIMIT = 4096;

/**
 * The operator notice for instructions too long for Claude Code. The
 * configured text is still sent whole; only the operator is warned.
 *
 * @param configured - The `instructions` setting, already validated; undefined when unset
 * @returns The notice when the composed instructions exceed the limit, else undefined
 */
export function overBudgetNotice(configured: string | undefined): string | undefined {
  const total = composeInstructions(configured).length;
  return total > CLIENT_INSTRUCTION_LIMIT
    ? `archil-mcp: the built-in and configured instructions total ${total} characters; Claude Code accepts ${CLIENT_INSTRUCTION_LIMIT} and may cut the rest. Shorten instructions in archil-mcp.json.`
    : undefined;
}

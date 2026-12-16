/**
 * The instructions the server sends at initialization: the built-in text that
 * explains the tools, followed by the `instructions` config setting when one is
 * set. Claude Code adds them to the session context next to the tool names.
 *
 * @summary Built-in and configured server instructions
 */

/**
 * Built-in server instructions. Clients that search their tools match against
 * these words, so the ones a search would use come first. Kept under the
 * 4,096 characters Claude Code accepts.
 */
export const SERVER_INSTRUCTIONS = [
  "Shell and files on a remote Archil disk: run commands (Bash) in a cloud sandbox, and read, write, edit, list and search files at /mnt/archil.",
  "Run a command with exec_command. Each command starts in a fresh environment, so only files under /mnt/archil persist between commands; follow a command that is still running with read_process. Optional checkoutPaths takes an exclusive write lock over those paths, waiting up to 5 s before the command starts; while held, other executions writing beneath them fail with EROFS and write_file or edit_file fails with DELEGATION_CONFLICT.",
  "The file tools (read_file, edit_file, write_file, list_files, glob, stat_file) start no compute. Their relative paths resolve from /mnt/archil, never from a command's cwd.",
  "read_file returns a page of lines and says which offset or charOffset continues when more remains, or gives a continuationToken for base64 chunks. Change part of a file with edit_file rather than rewriting it with write_file.",
  "Recursive list_files and glob skip .git and node_modules unless exclude says otherwise, and report skipped directories as excluded.",
  "Reuse operationId, writeId and cursors exactly when recovering a lost response.",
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

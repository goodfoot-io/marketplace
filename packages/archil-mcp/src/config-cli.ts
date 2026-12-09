/**
 * `archil-mcp config`: print the config and env files consulted and every resolved
 * setting with its source. Contacts nothing and never prints the API key.
 *
 * @summary The `archil-mcp config` command that reports resolved settings and the files they came from
 */

import {
  CONFIG_USAGE,
  ConfigError,
  type ConfigExplanation,
  explainConfig,
  HelpRequested,
  VersionRequested,
} from "./config.js";
import { sanitize } from "./errors.js";
import { SERVER_VERSION } from "./version.js";

export interface ConfigProcess {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
}

/**
 * Run `archil-mcp config` with `argv` after the `config` word. Help and
 * version requests print to stdout and succeed; configuration errors and
 * missing required settings are reported on stderr.
 *
 * @param argv - Arguments following the `config` word
 * @param io - Output streams, environment and working directory to resolve against
 * @returns Exit status: 0 on success, help or version; 2 for a configuration error or missing required settings
 * @throws {Error} Any unexpected error from resolving the configuration is rethrown unchanged
 */
export function runConfigCommand(argv: readonly string[], io: ConfigProcess): number {
  let explanation: ConfigExplanation;
  try {
    explanation = explainConfig(argv, io.env, io.cwd);
  } catch (error) {
    if (error instanceof HelpRequested) {
      io.stdout.write(`${CONFIG_USAGE}\n`);
      return 0;
    }
    if (error instanceof VersionRequested) {
      io.stdout.write(`${SERVER_VERSION}\n`);
      return 0;
    }
    if (error instanceof ConfigError) {
      io.stderr.write(`archil-mcp config: ${sanitize(error.message)}\n`);
      return 2;
    }
    throw error;
  }
  for (const warning of explanation.warnings) io.stderr.write(`${sanitize(warning)}\n`);
  io.stdout.write(formatExplanation(explanation));
  if (explanation.missing.length > 0) {
    io.stderr.write(`archil-mcp config: missing required settings: ${explanation.missing.join(", ")}.\n`);
    return 2;
  }
  return 0;
}

/**
 * Render an explanation as three sections (config files, env files and settings) with aligned columns.
 *
 * @param explanation - Resolved settings with the files that were consulted
 * @returns Multi-line report ending in a newline; the value column is padded to at most 48 characters
 */
export function formatExplanation(explanation: ConfigExplanation): string {
  const lines = ["Config files"];
  for (const file of explanation.files) {
    const status =
      file.origin === "explicit"
        ? `explicit (named by ${file.namedBy ?? "--config"})`
        : `${file.origin}, ${file.found ? "read" : "not found"}`;
    lines.push(`  ${file.path}  ${status}`);
  }
  lines.push("", "Env files");
  if (explanation.envFilesDisabled) lines.push("  none (--no-env-file)");
  for (const file of explanation.envFiles)
    lines.push(`  ${file.path}  ${file.status === "explicit" ? "explicit (named by --env-file)" : file.status}`);
  lines.push("", "Settings");
  const keyWidth = Math.max(...explanation.rows.map((row) => row.key.length));
  const valueWidth = Math.min(48, Math.max(...explanation.rows.map((row) => row.value.length)));
  for (const row of explanation.rows)
    lines.push(`  ${row.key.padEnd(keyWidth)}  ${row.value.padEnd(valueWidth)}  ${row.source}`);
  return `${lines.join("\n")}\n`;
}

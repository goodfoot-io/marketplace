#!/usr/bin/env node

/**
 * CLI entry point. `archil-mcp shell` hands over to the shell (shell-cli.ts),
 * `archil-mcp cp` to the copy command (copy-cli.ts), `archil-mcp config`
 * to the settings report (config-cli.ts) and `archil-mcp init` to the setup
 * wizard (init.ts).
 * `--help` and `--version` need no credentials and contact
 * nothing. A missing or invalid launch configuration exits 2; a failed
 * prerequisite exits 1 before any initialize response; an orderly shutdown
 * exits 0, or 1 when owned cleanup could not be confirmed.
 *
 * @summary CLI entry point for the archil-mcp server, shell, cp, config and init commands with exit code handling
 */

import { ConfigError, HelpRequested, parseConfig, startupNotices, USAGE, VersionRequested } from "./config.js";
import { runConfigCommand } from "./config-cli.js";
import { runCopyCommand } from "./copy-cli.js";
import { errorMessage, sanitize } from "./errors.js";
import { runInitCommand } from "./init.js";
import { SERVER_VERSION } from "./server.js";
import { runShellCommand } from "./shell-cli.js";
import { StartupError, startServer } from "./startup.js";

async function main(argv: readonly string[]): Promise<number> {
  if (argv[0] === "shell")
    return await runShellCommand(argv.slice(1), {
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
      cwd: process.cwd(),
    });
  if (argv[0] === "cp")
    return await runCopyCommand(argv.slice(1), {
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
      cwd: process.cwd(),
    });
  if (argv[0] === "init")
    return await runInitCommand(argv.slice(1), {
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
      cwd: process.cwd(),
    });
  if (argv[0] === "config")
    return runConfigCommand(argv.slice(1), {
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
      cwd: process.cwd(),
    });
  let config: ReturnType<typeof parseConfig>;
  try {
    config = parseConfig(argv, process.env);
  } catch (error) {
    if (error instanceof HelpRequested) {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (error instanceof VersionRequested) {
      process.stdout.write(`${SERVER_VERSION}\n`);
      return 0;
    }
    if (error instanceof ConfigError) {
      process.stderr.write(`archil-mcp: ${sanitize(error.message)}\n`);
      return 2;
    }
    throw error;
  }

  for (const notice of startupNotices(config)) process.stderr.write(`${sanitize(notice)}\n`);
  let running: Awaited<ReturnType<typeof startServer>>;
  try {
    running = await startServer(config);
  } catch (error) {
    process.stderr.write(
      `archil-mcp: ${sanitize(error instanceof StartupError ? error.message : errorMessage(error))}\n`,
    );
    return 1;
  }
  const onSignal = (signal: NodeJS.Signals): void => void running.shutdown(signal);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return await running.closed;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exit(code);
  },
  (error: unknown) => {
    process.stderr.write(`archil-mcp: failed to start: ${sanitize(errorMessage(error))}\n`);
    process.exit(1);
  },
);

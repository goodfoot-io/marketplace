#!/usr/bin/env node

/**
 * CLI entry point. `archil-mcp shell` hands over to the shell (shell-cli.ts),
 * `archil-mcp cp` to the copy command (copy-cli.ts), `archil-mcp config`
 * to the settings report (config-cli.ts) and `archil-mcp init` to the setup
 * wizard (init.ts).
 * `--help` and `--version` need no credentials and contact
 * nothing. A missing or invalid launch configuration exits 2; a failed local
 * prerequisite (diagnostics log, state directory, spool) exits 1 before any
 * initialize response. The Archil checks never end the process: they run in
 * the background once stdio is connected, and a failure is returned by each
 * tool call. An orderly shutdown exits 0, or 1 when owned cleanup could not
 * be confirmed.
 *
 * Each command's module is imported only when that command runs, so
 * `--help`, `--version` and `config` load neither the MCP server SDK nor the
 * `disk` SDK, and `shell` and `cp` skip the MCP server SDK. Node's module
 * compile cache is enabled first, so later starts reuse compiled code.
 *
 * @summary CLI entry point for the archil-mcp server, shell, cp, config and init commands with exit code handling
 */

import { enableCompileCache } from "node:module";
import { ConfigError, HelpRequested, parseConfig, startupNotices, USAGE, VersionRequested } from "./config.js";
import { errorMessage, sanitize } from "./errors.js";
import type { RunningServer } from "./serve.js";
import { SERVER_VERSION } from "./version.js";

// Static imports above are small; the command modules below load after the cache is on.
enableCompileCache();

async function main(argv: readonly string[]): Promise<number> {
  if (argv[0] === "shell") {
    const { runShellCommand } = await import("./shell-cli.js");
    return await runShellCommand(argv.slice(1), {
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
      cwd: process.cwd(),
    });
  }
  if (argv[0] === "cp") {
    const { runCopyCommand } = await import("./copy-cli.js");
    return await runCopyCommand(argv.slice(1), {
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
      cwd: process.cwd(),
    });
  }
  if (argv[0] === "init") {
    const { runInitCommand } = await import("./init.js");
    return await runInitCommand(argv.slice(1), {
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
      cwd: process.cwd(),
    });
  }
  if (argv[0] === "config") {
    const { runConfigCommand } = await import("./config-cli.js");
    return runConfigCommand(argv.slice(1), {
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
      cwd: process.cwd(),
    });
  }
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
  let running: RunningServer;
  try {
    const { startServer } = await import("./serve.js");
    running = await startServer(config);
  } catch (error) {
    process.stderr.write(`archil-mcp: ${errorMessage(error)}\n`);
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

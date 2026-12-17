/**
 * The MCP server with a 30-second task pin window, for the interactive
 * Claude Code live gate. It resolves its configuration exactly as the
 * `archil-mcp` entry point does (options, environment, `archil-mcp.json`,
 * `.env.archil` and `.env` from the working directory), then starts the
 * server on stdio with `RuntimeTuning { taskPinWindowMs: 30_000 }`, so a
 * 90-second command outlives the `ttlMs` its task was created with and the
 * gate can watch each poll extend the promise.
 *
 * It is the only caller of the tuning seam: the window is not a user setting,
 * and `scripts/` is never packed, so this runs only from a checkout:
 *
 *   claude --mcp-config gate.json …   # where gate.json runs
 *   tsx packages/archil-mcp/scripts/live-task-gate.ts --disk-id=…
 *
 * @summary Unpacked stdio server entry point with a 30-second task pin window, for the live task gate
 */

import { ConfigError, HelpRequested, parseConfig, startupNotices, USAGE, VersionRequested } from "../src/config.js";
import { errorMessage, sanitize } from "../src/errors.js";
import { startServer } from "../src/serve.js";
import { bundledSkillsRoot } from "../src/skills.js";
import { SERVER_VERSION } from "../src/version.js";

/** The pin window under test: short enough that a 90-second command outlives its first `ttlMs`. */
const GATE_PIN_WINDOW_MS = 30_000;

/**
 * Run the server as `main.ts` does, with the gate's pin window.
 *
 * @param argv - Command-line arguments after the script path
 * @returns The process exit code
 */
async function main(argv: readonly string[]): Promise<number> {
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
  process.stderr.write(`archil-mcp live gate: task pin window ${GATE_PIN_WINDOW_MS} ms\n`);
  const running = await startServer(config, { stdin: process.stdin, stdout: process.stdout }, bundledSkillsRoot(), {
    taskPinWindowMs: GATE_PIN_WINDOW_MS,
  });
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

/**
 * Process wiring for `archil-mcp cp`: option parsing, the object-access
 * prerequisites, human-readable reporting (a progress line on a terminal,
 * per-file lines with --verbose, a summary) and the exit status.
 *
 * @summary Process wiring for the `archil-mcp cp` command: reporting, progress and exit status
 */

import { COPY_USAGE, ConfigError, HelpRequested, parseCopyConfig, VersionRequested } from "./config.js";
import { Copier, type CopyReporter, type CopyStats, formatBytes, planCopy } from "./copy.js";
import { errorMessage, sanitize } from "./errors.js";
import type { ObjectClient } from "./object-client.js";
import type { openObjectAccess } from "./startup.js";
import { SERVER_VERSION } from "./version.js";

/** Some files failed and others were copied (rsync's partial-transfer status). */
export const PARTIAL_STATUS = 23;
export const INTERRUPTED_STATUS = 130;
const PROGRESS_INTERVAL_MS = 250;

export interface CopyProcess {
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream & { isTTY?: boolean; columns?: number };
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  /** Installs the interrupt handler; returns its removal. Defaults to SIGINT and SIGTERM. */
  onInterrupt?: (handler: () => void) => () => void;
  /** Replaces object access for tests. */
  openObjects?: typeof openObjectAccess;
}

/**
 * Run `archil-mcp cp` with `argv` after the `cp` word; resolves with the exit status.
 *
 * @param argv - Arguments following the `cp` word
 * @param io - Streams, environment, working directory and test hooks used instead of the process globals
 * @returns Exit status: 0 on success, 2 for a usage error, 1 for a startup or total failure, 23 for a partial transfer, 130 when interrupted
 */
export async function runCopyCommand(argv: readonly string[], io: CopyProcess): Promise<number> {
  let parsed: ReturnType<typeof parseCopyConfig>;
  let plan: ReturnType<typeof planCopy>;
  try {
    parsed = parseCopyConfig(argv, io.env, io.cwd);
    plan = planCopy(parsed.operands, parsed.options, io.cwd);
  } catch (error) {
    if (error instanceof HelpRequested) {
      io.stdout.write(`${COPY_USAGE}\n`);
      return 0;
    }
    if (error instanceof VersionRequested) {
      io.stdout.write(`${SERVER_VERSION}\n`);
      return 0;
    }
    if (error instanceof ConfigError) {
      io.stderr.write(`archil-mcp cp: ${sanitize(error.message)}\n`);
      return 2;
    }
    throw error;
  }
  const { options } = parsed;
  // Permission warnings always print; the API-key source line is informational.
  for (const warning of parsed.connection.envFileWarnings ?? []) io.stderr.write(`${sanitize(warning)}\n`);
  if (!options.quiet && parsed.connection.apiKeyFile !== undefined)
    io.stderr.write(`archil-mcp: using ARCHIL_API_KEY from ${sanitize(parsed.connection.apiKeyFile)}\n`);

  let objects: ObjectClient;
  try {
    // Loaded on demand so `cp --help` and usage errors skip the disk SDK.
    const open = io.openObjects ?? (await import("./startup.js")).openObjectAccess;
    objects = await open(parsed.connection);
  } catch (error) {
    io.stderr.write(`archil-mcp cp: ${errorMessage(error)}\n`);
    return 1;
  }

  const controller = new AbortController();
  const install =
    io.onInterrupt ??
    ((handler: () => void) => {
      process.on("SIGINT", handler);
      process.on("SIGTERM", handler);
      return () => {
        process.off("SIGINT", handler);
        process.off("SIGTERM", handler);
      };
    });
  const remove = install(() => controller.abort());

  // With file bytes going to standard output, listing lines move to stderr so they cannot mix into the data.
  const listTo = plan.dest.kind === "stdio" ? io.stderr : io.stdout;
  const reporter = new ConsoleReporter(io, options.quiet, options.verbose || options.dryRun, listTo);
  const started = Date.now();
  let stats: CopyStats;
  try {
    stats = await new Copier(objects, options, reporter, io, controller.signal).run(plan);
  } finally {
    remove();
    reporter.stop();
  }
  if (!options.quiet) io.stderr.write(`archil-mcp cp: ${summary(stats, options.dryRun, Date.now() - started)}\n`);
  if (stats.interrupted) return INTERRUPTED_STATUS;
  if (stats.failed === 0) return 0;
  return stats.files + stats.directories > 0 ? PARTIAL_STATUS : 1;
}

function summary(stats: CopyStats, dryRun: boolean, elapsedMs: number): string {
  const what = [`${stats.files} ${plural(stats.files, "file")} (${formatBytes(stats.bytes)})`];
  if (stats.directories > 0) what.push(`${stats.directories} ${plural(stats.directories, "directory", "directories")}`);
  const head = dryRun
    ? `dry run: would copy ${what.join(" and ")}`
    : `copied ${what.join(" and ")} in ${(elapsedMs / 1000).toFixed(1)} s`;
  const tail: string[] = [];
  if (stats.skipped > 0) tail.push(`${stats.skipped} skipped`);
  if (stats.failed > 0) tail.push(`${stats.failed} failed`);
  if (stats.interrupted) tail.push("interrupted");
  return tail.length === 0 ? `${head}.` : `${head}; ${tail.join(", ")}.`;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return count === 1 ? one : many;
}

/**
 * Errors and warnings always go to stderr. With a terminal on stderr and
 * neither --quiet nor --verbose, one line shows files done, bytes moved and
 * the rate; it is cleared before anything else prints.
 */
class ConsoleReporter implements CopyReporter {
  private totalFiles = 0;
  private totalBytes = 0;
  private doneFiles = 0;
  private movedBytes = 0;
  private readonly started = Date.now();
  private timer: NodeJS.Timeout | null = null;
  private lineShown = false;

  constructor(
    private readonly io: CopyProcess,
    private readonly quiet: boolean,
    private readonly listing: boolean,
    private readonly listTo: NodeJS.WritableStream,
  ) {}

  totals(files: number, bytes: number): void {
    this.totalFiles = files;
    this.totalBytes = bytes;
    if (this.io.stderr.isTTY === true && !this.quiet && !this.listing && files > 0)
      this.timer = setInterval(() => this.draw(), PROGRESS_INTERVAL_MS);
  }

  copied(from: string, to: string, bytes: number): void {
    this.doneFiles++;
    if (this.listing) this.line(this.listTo, `${from} -> ${to} (${formatBytes(bytes)})`);
  }

  createdDirectory(to: string): void {
    if (this.listing) this.line(this.listTo, `mkdir ${to}`);
  }

  skipped(subject: string, reason: string): void {
    if (!this.quiet) this.line(this.io.stderr, `archil-mcp cp: skipped ${subject}: ${reason}`);
  }

  failed(subject: string, message: string): void {
    this.line(this.io.stderr, `archil-mcp cp: ${subject}: ${sanitize(message)}`);
  }

  planned(line: string): void {
    this.line(this.listTo, line);
  }

  progress(bytes: number): void {
    this.movedBytes += bytes;
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.clear();
  }

  private line(stream: NodeJS.WritableStream, text: string): void {
    this.clear();
    stream.write(`${text}\n`);
  }

  private clear(): void {
    if (!this.lineShown) return;
    this.io.stderr.write("\r\u001b[2K");
    this.lineShown = false;
  }

  private draw(): void {
    const seconds = Math.max((Date.now() - this.started) / 1000, 0.001);
    const text = `${this.doneFiles}/${this.totalFiles} files  ${formatBytes(this.movedBytes)} of ${formatBytes(
      this.totalBytes,
    )}  ${formatBytes(this.movedBytes / seconds)}/s`;
    const columns = this.io.stderr.columns ?? 0;
    const width = columns >= 20 ? columns : 80;
    this.io.stderr.write(`\r\u001b[2K${text.slice(0, width - 1)}`);
    this.lineShown = true;
  }
}

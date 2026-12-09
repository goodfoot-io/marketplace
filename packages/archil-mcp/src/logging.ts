/**
 * Operator diagnostics (configuration.md, Local state and diagnostics).
 *
 * Human-readable notices go to stderr; stdout belongs to JSON-RPC. The
 * optional JSONL file is created owner-only, appended to, and must be a
 * regular non-symlink file in an existing directory. Records carry bounded
 * identifiers, states, timings, byte counts and sanitized failure text — never
 * command text, environment values, input, output, file contents or
 * credentials.
 *
 * @summary Owner-only JSONL diagnostics and stderr operator notices
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, writeSync } from "node:fs";
import { sanitize } from "./errors.js";

export type LogFields = Readonly<Record<string, string | number | boolean | null>>;

export interface Logger {
  event(name: string, fields?: LogFields): void;
  notice(text: string): void;
  close(): void;
}

export class LogFileError extends Error {
  override readonly name = "LogFileError";
}

export class DiagnosticLogger implements Logger {
  private fd: number | undefined;
  private failed = false;

  constructor(
    logFile: string | undefined,
    private readonly stderr: NodeJS.WritableStream = process.stderr,
  ) {
    if (logFile !== undefined) this.fd = openLogFile(logFile);
  }

  event(name: string, fields: LogFields = {}): void {
    if (this.fd === undefined || this.failed) return;
    const record: Record<string, string | number | boolean | null> = { time: new Date().toISOString(), event: name };
    for (const [key, value] of Object.entries(fields))
      record[key] = typeof value === "string" ? sanitize(value).slice(0, 2000) : value;
    try {
      writeSync(this.fd, `${JSON.stringify(record)}\n`);
    } catch (error) {
      this.failed = true;
      this.notice(`archil-mcp: diagnostic log writes failed and are disabled: ${sanitize(String(error))}`);
    }
  }

  notice(text: string): void {
    this.stderr.write(`${sanitize(text)}\n`);
  }

  close(): void {
    if (this.fd === undefined) return;
    try {
      closeSync(this.fd);
    } catch (error) {
      this.notice(`archil-mcp: closing the diagnostic log failed: ${sanitize(String(error))}`);
    }
    this.fd = undefined;
  }
}

function openLogFile(path: string): number {
  try {
    const existing = lstatSync(path);
    if (existing.isSymbolicLink()) throw new LogFileError(`the diagnostic log ${path} is a symbolic link.`);
    if (!existing.isFile()) throw new LogFileError(`the diagnostic log ${path} is not a regular file.`);
  } catch (error) {
    if (error instanceof LogFileError) throw error;
    if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"))
      throw new LogFileError(`the diagnostic log ${path} cannot be inspected.`);
  }
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  } catch {
    throw new LogFileError(`the diagnostic log ${path} cannot be opened for appending; its directory must exist.`);
  }
  if (!fstatSync(fd).isFile()) {
    closeSync(fd);
    throw new LogFileError(`the diagnostic log ${path} is not a regular file.`);
  }
  return fd;
}

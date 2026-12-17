/**
 * The grep tool: searches the text of files under a directory through the
 * object API, without starting compute.
 *
 * Files come from the same ordered tree scan as glob and recursive listings,
 * so excluded directories are skipped without being listed. Up to
 * {@link GREP_CONCURRENCY} files are fetched at once, but matches are
 * emitted strictly in key order. Files larger than {@link GREP_FILE_BYTES}
 * and 0-byte entries (empty files, symbolic links and special files, which
 * the listing cannot tell apart) are counted and never fetched; a file with
 * NUL in its first 8 KiB or invalid UTF-8 is counted as binary. A page stops
 * at the match limit, the result byte budget, the call's time budget or the
 * per-call transfer cap, says which, and carries a continuation token that
 * resumes at the next unreported line.
 *
 * A JavaScript regular expression cannot be interrupted, so regex matching
 * runs in a worker thread that the call terminates when its budget runs out;
 * a catastrophic pattern cannot stall the server's event loop.
 *
 * @summary Object-API content search with ordered, capped, continuable pages and a regex watchdog
 */

import type { Limits } from "./config.js";
import type { ObjectClient, OperationBudget } from "./object-client.js";
import type { WorkspacePath } from "./paths.js";
import type { ScanState } from "./tree-scan.js";

/** Files fetched at once. */
export const GREP_CONCURRENCY = 16;
/** Larger files are counted as too large and never fetched: the read limit. */
export const GREP_FILE_BYTES = 1_048_576;
/** No new fetch starts once a call has transferred this many bytes. */
export const GREP_BYTES_PER_CALL = 64 * 1024 * 1024;
/** Characters of a match line kept around its first match. */
export const GREP_LINE_CHARS = 240;
/** Leading bytes checked for NUL to tell a binary file. */
export const GREP_SNIFF_BYTES = 8192;

/** One matching line as returned. */
export interface GrepMatch {
  path: string;
  line: number;
  text: string;
  cut?: true;
}

/** Where the first match in a line starts and how long it is, in UTF-16 code units. */
export interface LineMatch {
  index: number;
  length: number;
}

/** A search pattern compiled once per call. */
export type CompiledPattern =
  | { kind: "literal"; text: string }
  | { kind: "regex"; source: string; flags: string; expression: RegExp; worker: boolean };

/** A file entry taken from the scan but not yet fully reported. */
export interface PendingEntry {
  key: string;
  sizeBytes: number;
}

/** Continuation state of a grep query; plain data so a token can carry it. */
export interface GrepState {
  kind: "grep";
  /** The scan after every entry already taken. */
  scan: ScanState;
  /** Entries taken from the scan, in key order, that the next page processes first. */
  pending: PendingEntry[];
  /** Line of `pending[0]` to resume at; 1 starts the file. */
  resumeLine: number;
  /** ETag of `pending[0]` when the page stopped inside it; a different ETag restarts the file at line 1. */
  etag: string | null;
}

/** Arguments of one grep call after schema validation. */
export interface GrepQuery {
  pattern: string;
  regex: boolean;
  ignoreCase: boolean;
  directory: WorkspacePath;
  include?: string | undefined;
  exclude: readonly string[];
  limit: number;
}

/** What `FileTools` lends a search: the root check, exclusion matching and the result fit. */
export interface GrepHost {
  /** Throw NOT_FOUND, NOT_DIRECTORY or SYMLINK_NOT_FOLLOWED unless `path` is a directory. */
  verifyRoot(path: WorkspacePath, budget: OperationBudget): Promise<void>;
  /** Compile exclusion names into one matcher. */
  excludes(names: readonly string[]): (name: string) => boolean;
  /** Keep a completed page within the result budget. */
  fit(result: Record<string, unknown>): Record<string, unknown>;
}

/**
 * Compile the call's pattern.
 *
 * @param pattern - Pattern text from the caller
 * @param options - Matching mode
 * @param options.regex - Treat the pattern as a regular expression
 * @param options.ignoreCase - Match regardless of case
 * @returns The compiled pattern
 * @throws {DomainError} INVALID_PATTERN for a regular expression that does not compile
 */
export function compilePattern(pattern: string, options: { regex: boolean; ignoreCase: boolean }): CompiledPattern {
  void pattern;
  void options;
  throw new Error("Not Implemented");
}

/**
 * The first match of `pattern` in one line, on the calling thread.
 *
 * @param line - One line without its line break
 * @param pattern - Compiled pattern
 * @returns Where the first match starts and its length, or null
 * @throws {Error} Not Implemented until the literal and regex matchers land
 */
export function matchLine(line: string, pattern: CompiledPattern): LineMatch | null {
  void line;
  void pattern;
  throw new Error("Not Implemented");
}

/**
 * Cut a long line to a window of `width` characters around its first match,
 * marking each cut end with `…` and never splitting a surrogate pair.
 *
 * @param line - One line without its line break
 * @param match - The line's first match
 * @param width - Most characters of the line to keep
 * @returns The text to show and whether anything was cut
 * @throws {Error} Not Implemented until line cutting lands
 */
export function cutLine(line: string, match: LineMatch, width = GREP_LINE_CHARS): { text: string; cut: boolean } {
  void line;
  void match;
  void width;
  throw new Error("Not Implemented");
}

export class Grep {
  constructor(
    private readonly objects: ObjectClient,
    private readonly limits: Limits,
    private readonly host: GrepHost,
  ) {}

  /**
   * Search one page.
   *
   * @param query - Validated arguments
   * @param resumed - State from the previous page's token, or undefined for a fresh search
   * @param budget - The call's operation budget
   * @returns The page result and the state to resume from, or null when the search is complete
   */
  async search(
    query: GrepQuery,
    resumed: GrepState | undefined,
    budget: OperationBudget,
  ): Promise<{ result: Record<string, unknown>; state: GrepState | null }> {
    void this.objects;
    void this.limits;
    void this.host;
    void query;
    void resumed;
    void budget;
    throw new Error("Not Implemented");
  }
}

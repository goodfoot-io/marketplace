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

import { Worker } from "node:worker_threads";
import type { Limits } from "./config.js";
import { DomainError, errorMessage } from "./errors.js";
import { compileGlob } from "./glob.js";
import type { ObjectClient, OperationBudget } from "./object-client.js";
import { absoluteFromKey, type WorkspacePath } from "./paths.js";
import { GREP_EMPTY_MATCHES, renderGrepRestart } from "./response-text.js";
import { resultBytes as renderedBytes, textBytes } from "./result-budget.js";
import { type ScanState, startScan, TreeScan } from "./tree-scan.js";

/** Files fetched at once. */
export const GREP_CONCURRENCY = 16;
/** Larger files are counted as too large and never fetched: the read limit. */
export const GREP_FILE_BYTES = 1_048_576;
/** No new fetch starts once a call has started fetching this many bytes. */
export const GREP_BYTES_PER_CALL = 64 * 1024 * 1024;
/** Characters of a match line kept around its first match. */
export const GREP_LINE_CHARS = 240;
/** Leading bytes checked for NUL to tell a binary file. */
export const GREP_SNIFF_BYTES = 8192;
/** Entries taken from the scan ahead of the one being matched; bounds memory and the continuation state. */
const LOOKAHEAD_ENTRIES = 64;
/** See `PAGE_RESERVE_MS` in files.ts: no new request starts with less budget than this once a page has progress. */
const PAGE_RESERVE_MS = 5_000;
/** Reserve for a continuation token when sizing a page; sealed tokens are much shorter. */
const TOKEN_PLACEHOLDER = "x".repeat(256);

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

/** What `FileTools` lends a search: the root check, exclusion matching and the excluded-directory report. */
export interface GrepHost {
  /** Throw NOT_FOUND, NOT_DIRECTORY or SYMLINK_NOT_FOLLOWED unless `path` is a directory. */
  verifyRoot(path: WorkspacePath, budget: OperationBudget): Promise<void>;
  /** Compile exclusion names into one matcher. */
  excludes(names: readonly string[]): (name: string) => boolean;
  /** The `excluded` field for the subtrees a page skipped. */
  excludedReport(prefixes: readonly string[]): { excluded?: { count: number; directories: string[] } };
}

/**
 * Compile the call's pattern. A plain literal is matched with `indexOf`; a
 * case-insensitive literal becomes an escaped regular expression, which
 * cannot backtrack and so runs on the calling thread; a caller's regular
 * expression is compiled here to refuse bad syntax and then runs in a worker.
 *
 * @param pattern - Pattern text from the caller
 * @param options - Matching mode
 * @param options.regex - Treat the pattern as a regular expression
 * @param options.ignoreCase - Match regardless of case
 * @returns The compiled pattern
 * @throws {DomainError} INVALID_PATTERN for a regular expression that does not compile
 */
export function compilePattern(pattern: string, options: { regex: boolean; ignoreCase: boolean }): CompiledPattern {
  if (!options.regex && !options.ignoreCase) return { kind: "literal", text: pattern };
  // Under the u flag only syntax characters may be escaped.
  const source = options.regex ? pattern : pattern.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&");
  const flags = options.ignoreCase ? "iu" : "u";
  try {
    return { kind: "regex", source, flags, expression: new RegExp(source, flags), worker: options.regex };
  } catch (error) {
    throw new DomainError(
      "INVALID_PATTERN",
      `The regular expression ${JSON.stringify(pattern)} does not compile: ${errorMessage(error)}`,
      { recovery: "Fix the regular expression, or search for the text literally with regex false." },
    );
  }
}

/**
 * The first match of `pattern` in one line, on the calling thread.
 *
 * @param line - One line without its line break
 * @param pattern - Compiled pattern
 * @returns Where the first match starts and its length, or null
 */
export function matchLine(line: string, pattern: CompiledPattern): LineMatch | null {
  if (pattern.kind === "literal") {
    const index = line.indexOf(pattern.text);
    return index === -1 ? null : { index, length: pattern.text.length };
  }
  const found = pattern.expression.exec(line);
  return found === null ? null : { index: found.index, length: found[0].length };
}

/**
 * Cut a long line to a window of `width` characters around its first match,
 * marking each cut end with `…` and never splitting a surrogate pair.
 *
 * @param line - One line without its line break
 * @param match - The line's first match
 * @param width - Most characters of the line to keep
 * @returns The text to show and whether anything was cut
 */
export function cutLine(line: string, match: LineMatch, width = GREP_LINE_CHARS): { text: string; cut: boolean } {
  if (line.length <= width) return { text: line, cut: false };
  const shown = Math.min(match.length, width);
  let end = Math.min(line.length, Math.max(0, match.index - Math.floor((width - shown) / 2)) + width);
  let start = Math.max(0, end - width);
  if (start > 0 && isLowSurrogate(line.charCodeAt(start))) start++;
  if (end < line.length && isHighSurrogate(line.charCodeAt(end - 1))) end--;
  return { text: `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`, cut: true };
}

/** A queued entry: classified by its listed size, and fetched ahead when it is a candidate. */
interface QueueItem {
  entry: PendingEntry;
  kind: "empty" | "tooLarge" | "candidate";
  fetch?: Promise<FetchOutcome>;
}

type FetchOutcome =
  | { kind: "ok"; bytes: Uint8Array; etag: string | null }
  | { kind: "gone" }
  | { kind: "tooLarge" }
  | { kind: "special" }
  | { kind: "failed"; error: unknown };

/** One match found in a file: its line number, start and length. */
type Found = [line: number, index: number, length: number];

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
   * @returns The page result without its token, and the state to resume from, or null when the search is complete
   * @throws {DomainError} INVALID_PATTERN for a bad expression or one that stalls on the page's first file; root and provider errors
   */
  async search(
    query: GrepQuery,
    resumed: GrepState | undefined,
    budget: OperationBudget,
  ): Promise<{ result: Record<string, unknown>; state: GrepState | null }> {
    const pattern = compilePattern(query.pattern, query);
    const globLimits = { patternBytes: this.limits.globPatternBytes, alternatives: this.limits.globAlternatives };
    const include = query.include === undefined ? null : compileGlob(query.include, globLimits);
    const literalPrefix = include?.literalPrefix ?? "";
    const directory = query.directory;
    const base = directory.key === "" ? "" : `${directory.key}/`;
    const scan = new TreeScan(
      this.objects,
      { base, exemptDepth: literalPrefix.split("/").length - 1, excludes: this.host.excludes(query.exclude) },
      resumed === undefined ? startScan(`${base}${literalPrefix}`) : structuredClone(resumed.scan),
    );
    const matcher = pattern.kind === "regex" && pattern.worker ? new WorkerMatcher(pattern) : new LocalMatcher(pattern);
    const page = new GrepPage(query, directory, this.limits.resultBytes);
    // A fresh search of a subdirectory proves its root once: any key beneath it is proof.
    let rootProven = resumed !== undefined || directory.key === "";
    const queue: QueueItem[] = (resumed?.pending ?? []).map(classify);
    let resume = { line: resumed?.resumeLine ?? 1, etag: resumed?.etag ?? null };
    let progress = false;
    let startedBytes = 0;
    let scanDone = false;

    /**
     * No new request starts once the page has progress and the budget is down to its reserve.
     *
     * @returns Whether another listing or fetch may start
     */
    const mayRequest = (): boolean => !(progress && budget.remainingMs() < PAGE_RESERVE_MS);
    // Keep up to GREP_CONCURRENCY unconsumed fetches running, in key order.
    const startFetches = (): void => {
      let inFlight = 0;
      for (const item of queue) {
        if (item.kind !== "candidate") continue;
        if (item.fetch !== undefined) {
          inFlight++;
        } else {
          if (inFlight >= GREP_CONCURRENCY || !mayRequest() || startedBytes >= GREP_BYTES_PER_CALL) return;
          startedBytes += item.entry.sizeBytes;
          item.fetch = this.fetch(item.entry.key, budget);
          inFlight++;
        }
      }
    };
    /**
     * Take entries from the scan until the lookahead holds enough candidates
     * to keep the fetch window full, listing as needed.
     *
     * @returns False when a listing was needed but the budget forbids it
     */
    const fill = async (): Promise<boolean> => {
      while (!scanDone && queue.length < LOOKAHEAD_ENTRIES) {
        if (queue.filter((item) => item.kind === "candidate").length >= GREP_CONCURRENCY) break;
        const next = scan.peek();
        if (next === null) {
          scanDone = true;
          break;
        }
        if (next === undefined) {
          if (!mayRequest()) return false;
          const received = await scan.fetch(budget);
          if (!rootProven) {
            if (received === 0) await this.host.verifyRoot(directory, budget);
            rootProven = true;
          }
          continue;
        }
        scan.take();
        if (next.key.endsWith("/") || next.sizeBytes === null) continue;
        if (include !== null && !include.matches(next.key.slice(base.length))) continue;
        queue.push(classify({ key: next.key, sizeBytes: next.sizeBytes }));
      }
      return true;
    };

    try {
      for (;;) {
        const listed = await fill();
        startFetches();
        const head = queue[0];
        if (head === undefined) {
          if (!listed) page.stop("budget");
          break;
        }
        if (head.kind !== "candidate") {
          page.skip(head.kind === "empty" ? "empty" : "tooLarge");
          queue.shift();
          resume = { line: 1, etag: null };
          progress = true;
          continue;
        }
        if (head.fetch === undefined) {
          page.stop(startedBytes >= GREP_BYTES_PER_CALL ? "bytesLimit" : "budget");
          break;
        }
        const outcome = await head.fetch;
        if (outcome.kind === "failed") {
          if (progress && outcome.error instanceof DomainError && outcome.error.code === "FILE_OPERATION_TIMEOUT") {
            page.stop("budget");
            break;
          }
          throw outcome.error;
        }
        if (outcome.kind !== "ok") {
          // Removed since it was listed: nothing to search. Grown past the limit, or not a regular file: skipped.
          if (outcome.kind === "tooLarge") page.skip("tooLarge");
          if (outcome.kind === "special") page.skip("empty");
          queue.shift();
          resume = { line: 1, etag: null };
          progress = true;
          continue;
        }
        const path = absoluteFromKey(head.entry.key);
        const lines = textLines(outcome.bytes);
        page.read(outcome.bytes.byteLength);
        if (lines === null) {
          page.skip("binary");
          queue.shift();
          resume = { line: 1, etag: null };
          progress = true;
          continue;
        }
        if (resume.line > 1 && outcome.etag !== resume.etag) {
          page.restarted(path);
          resume = { line: 1, etag: null };
        }
        let found: Found[];
        try {
          found = await matcher.match(lines, resume.line, budget);
        } catch (error) {
          if (!(error instanceof Stalled)) throw error;
          if (!progress)
            throw new DomainError(
              "INVALID_PATTERN",
              `The pattern did not finish on ${path} within the ${Math.round(budget.totalMs / 1000)}-second time budget.`,
              { recovery: "Simplify the regular expression, narrow the search with include, or search literally." },
            );
          page.stop("budget");
          resume = { line: resume.line, etag: outcome.etag };
          break;
        }
        const stoppedAt = page.add(path, lines, found);
        if (stoppedAt !== null) {
          resume = { line: stoppedAt, etag: outcome.etag };
          if (stoppedAt > lines.length) {
            queue.shift();
            resume = { line: 1, etag: null };
          }
          page.filesScanned++;
          progress = true;
          if (page.stoppedBy === "matchLimit" && stoppedAt > lines.length) {
            // The limit fell on the file's last match: stop only if anything remains.
            if (queue.length === 0 && (await this.scanFinished(scan, budget, mayRequest))) page.stoppedBy = null;
          }
          break;
        }
        page.filesScanned++;
        progress = true;
        queue.shift();
        resume = { line: 1, etag: null };
      }
    } finally {
      matcher.close();
    }
    const state: GrepState | null =
      page.stoppedBy === null
        ? null
        : {
            kind: "grep",
            scan: scan.state,
            pending: queue.map((item) => item.entry),
            resumeLine: resume.line,
            etag: resume.etag,
          };
    return { result: page.result(this.host.excludedReport(scan.excluded)), state };
  }

  /**
   * Whether the scan has nothing left, listing once more if it must find out.
   *
   * @param scan - The page's scan
   * @param budget - The call's operation budget
   * @param mayRequest - Whether the budget still allows a listing
   * @returns True only when the scan is known to be complete
   */
  private async scanFinished(scan: TreeScan, budget: OperationBudget, mayRequest: () => boolean): Promise<boolean> {
    for (;;) {
      const next = scan.peek();
      if (next === null) return true;
      if (next !== undefined || !mayRequest()) return false;
      await scan.fetch(budget);
    }
  }

  /**
   * Fetch one candidate file, never rejecting: the outcome is consumed in key
   * order, possibly after the page has stopped, so a rejection must not go
   * unhandled.
   *
   * @param key - Object key of the file
   * @param budget - The call's operation budget
   * @returns The bytes and ETag, or why there are none
   */
  private async fetch(key: string, budget: OperationBudget): Promise<FetchOutcome> {
    try {
      const read = await this.objects.getBounded(key, GREP_FILE_BYTES, budget);
      if (read.kind === "notFound") return { kind: "gone" };
      if (read.kind === "tooLarge") return { kind: "tooLarge" };
      return { kind: "ok", bytes: read.bytes, etag: read.metadata.etag };
    } catch (error) {
      if (error instanceof DomainError && error.code === "UNSUPPORTED_FILE_TYPE") return { kind: "special" };
      return { kind: "failed", error };
    }
  }
}

function classify(entry: PendingEntry): QueueItem {
  if (entry.sizeBytes === 0) return { entry, kind: "empty" };
  if (entry.sizeBytes > GREP_FILE_BYTES) return { entry, kind: "tooLarge" };
  return { entry, kind: "candidate" };
}

/**
 * A file's lines, or null for a binary file: NUL in its first bytes, or not valid UTF-8.
 * A `\r` before the newline is dropped, so CRLF files match and print like LF files.
 *
 * @param bytes - The whole file
 * @returns Lines without their line breaks, or null
 */
function textLines(bytes: Uint8Array): string[] | null {
  if (bytes.subarray(0, GREP_SNIFF_BYTES).includes(0)) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if (text === "") return [];
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

/** The page being built: matches within the limit and the result byte budget, and what was scanned. */
class GrepPage {
  readonly matches: GrepMatch[] = [];
  readonly skipped = { binary: 0, tooLarge: 0, empty: 0 };
  filesScanned = 0;
  bytesRead = 0;
  stoppedBy: "matchLimit" | "resultBytes" | "budget" | "bytesLimit" | null = null;
  private restartedFile: string | null = null;
  private usedBytes = 0;
  private budgetBytes: number;

  constructor(
    private readonly query: GrepQuery,
    private readonly directory: WorkspacePath,
    private readonly resultBytes: number,
  ) {
    this.budgetBytes = this.matchBudget();
  }

  skip(kind: keyof GrepPage["skipped"]): void {
    this.skipped[kind]++;
  }

  read(bytes: number): void {
    this.bytesRead += bytes;
  }

  stop(reason: NonNullable<GrepPage["stoppedBy"]>): void {
    this.stoppedBy = reason;
  }

  restarted(path: string): void {
    this.restartedFile = path;
    this.budgetBytes -= textBytes(renderGrepRestart(path)) + 1;
  }

  /**
   * Add a file's matches in line order until the limit or the byte budget stops the page.
   *
   * @param path - The file's absolute path
   * @param lines - The file's lines
   * @param found - Its matches from the resume line on
   * @returns The line to resume at when the page stopped in this file (past the last line when nothing in it remains), or null
   * @throws {DomainError} RESOURCE_UNAVAILABLE when the first match alone cannot fit the result
   */
  add(path: string, lines: readonly string[], found: readonly Found[]): number | null {
    for (const [line, index, length] of found) {
      if (this.matches.length >= this.query.limit) {
        this.stoppedBy = "matchLimit";
        return line;
      }
      const shown = cutLine(lines[line - 1] ?? "", { index, length });
      const match: GrepMatch = { path, line, text: shown.text, ...(shown.cut ? { cut: true as const } : {}) };
      const cost = textBytes(`${path}:${line}:${shown.text}`) + 1;
      if (this.usedBytes + cost > this.budgetBytes) {
        if (this.matches.length === 0)
          throw new DomainError(
            "RESOURCE_UNAVAILABLE",
            `One match line exceeds the ${this.resultBytes}-byte result limit.`,
            { recovery: "Raise resultBytes." },
          );
        this.stoppedBy = "resultBytes";
        return line;
      }
      this.matches.push(match);
      this.usedBytes += cost;
      if (this.matches.length >= this.query.limit) {
        this.stoppedBy = "matchLimit";
        return line + 1;
      }
    }
    return null;
  }

  result(excluded: { excluded?: { count: number; directories: string[] } }): Record<string, unknown> {
    return {
      ...this.skeleton(),
      matches: this.matches,
      filesScanned: this.filesScanned,
      bytesRead: this.bytesRead,
      skipped: { ...this.skipped },
      ...excluded,
      ...(this.restartedFile === null ? {} : { restartedFile: this.restartedFile }),
      stoppedBy: this.stoppedBy,
    };
  }

  private skeleton(): Record<string, unknown> {
    return {
      resultKind: "matches",
      pattern: this.query.pattern,
      regex: this.query.regex,
      ignoreCase: this.query.ignoreCase,
      directory: this.directory.absolute,
    };
  }

  /**
   * Rendered bytes left for match lines after the longest form of every
   * other line, including a continuation token and the excluded report.
   *
   * @returns Budget for match line bytes plus their newlines
   * @throws {DomainError} RESOURCE_UNAVAILABLE when the fixed lines alone fill the result limit
   */
  private matchBudget(): number {
    const placeholder = Number.MAX_SAFE_INTEGER;
    const fixed = Math.max(
      ...(["matchLimit", "resultBytes", "budget", "bytesLimit"] as const).map((stoppedBy) =>
        renderedBytes({
          ...this.skeleton(),
          matches: [],
          filesScanned: placeholder,
          bytesRead: placeholder,
          skipped: { binary: placeholder, tooLarge: placeholder, empty: placeholder },
          excluded: { count: placeholder, directories: [] },
          stoppedBy,
          continuationToken: TOKEN_PLACEHOLDER,
        }),
      ),
    );
    // Match lines replace the "No matches" line; each costs its text and a newline.
    const budget = this.resultBytes - fixed + textBytes(GREP_EMPTY_MATCHES) + 1;
    if (budget <= 0)
      throw new DomainError(
        "RESOURCE_UNAVAILABLE",
        `The ${this.resultBytes}-byte result limit cannot fit a match line.`,
        { recovery: "Raise resultBytes." },
      );
    return budget;
  }
}

/** Raised when a regular expression did not finish within the call's budget. */
class Stalled extends Error {}

interface Matcher {
  match(lines: readonly string[], fromLine: number, budget: OperationBudget): Promise<Found[]>;
  close(): void;
}

/** Literal and escaped-literal matching on the calling thread; neither can backtrack. */
class LocalMatcher implements Matcher {
  constructor(private readonly pattern: CompiledPattern) {}

  async match(lines: readonly string[], fromLine: number): Promise<Found[]> {
    const found: Found[] = [];
    for (let index = fromLine - 1; index < lines.length; index++) {
      const match = matchLine(lines[index] ?? "", this.pattern);
      if (match !== null) found.push([index + 1, match.index, match.length]);
    }
    return found;
  }

  close(): void {}
}

/**
 * The worker's whole program: an inline script with no imports, so it runs
 * the same from `src/` under vitest and from the build.
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const expression = new RegExp(workerData.source, workerData.flags);
parentPort.on("message", ({ lines, fromLine }) => {
  const found = [];
  for (let index = fromLine - 1; index < lines.length; index++) {
    const match = expression.exec(lines[index]);
    if (match !== null) found.push([index + 1, match.index, match[0].length]);
  }
  parentPort.postMessage(found);
});
`;

/**
 * A caller's regular expression, matched in one worker thread per call. A
 * JavaScript regular expression cannot be interrupted, so the main thread,
 * which the worker cannot block, terminates it when the call's budget runs
 * out; a catastrophic pattern cannot stall the server's event loop.
 */
class WorkerMatcher implements Matcher {
  private worker: Worker | null = null;

  constructor(private readonly pattern: Extract<CompiledPattern, { kind: "regex" }>) {}

  async match(lines: readonly string[], fromLine: number, budget: OperationBudget): Promise<Found[]> {
    const worker =
      this.worker ??
      new Worker(WORKER_SOURCE, { eval: true, workerData: { source: this.pattern.source, flags: this.pattern.flags } });
    this.worker = worker;
    return await new Promise<Found[]>((resolve, reject) => {
      const settle = (): void => {
        clearTimeout(timer);
        worker.off("message", onMessage);
        worker.off("error", onError);
      };
      const onMessage = (found: Found[]): void => {
        settle();
        resolve(found);
      };
      const onError = (error: Error): void => {
        settle();
        this.close();
        reject(error);
      };
      const timer = setTimeout(
        () => {
          settle();
          this.close();
          reject(new Stalled());
        },
        Math.max(1, budget.remainingMs()),
      );
      worker.on("message", onMessage);
      worker.on("error", onError);
      worker.postMessage({ lines, fromLine });
    });
  }

  close(): void {
    const worker = this.worker;
    this.worker = null;
    if (worker !== null) void worker.terminate();
  }
}

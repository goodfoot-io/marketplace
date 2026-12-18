/**
 * The grep tool: searches the text of files under a directory through the
 * object API, without starting compute.
 *
 * Files come from the same ordered tree scan as glob and recursive listings,
 * so excluded directories are skipped without being listed. Up to
 * {@link GREP_CONCURRENCY} files are fetched at once, but matches are
 * emitted strictly in key order. A file larger than {@link GREP_FILE_BYTES}
 * is searched in bounded ranges of {@link GREP_RANGE_BYTES}, its lines
 * numbered across them and every range checked against the first one's ETag;
 * one that changes is searched again from line 1, once. 0-byte entries (empty
 * files, symbolic links and special files, which the listing cannot tell
 * apart) are counted and never fetched; a file with NUL in its first 8 KiB or
 * invalid UTF-8 is counted as binary. A file that could not be searched in
 * full (a line over {@link GREP_LINE_BYTES}, or changes on every read) is
 * named, so the search does not read as complete. A page stops at the match
 * limit, the result byte budget, the call's time budget or the per-call
 * transfer cap, says which, and carries a continuation token that resumes at
 * the next unreported line, inside a large file by byte position.
 *
 * A JavaScript regular expression cannot be interrupted, so regex matching
 * runs in a worker thread that the call terminates when its budget runs out;
 * a catastrophic pattern cannot stall the server's event loop.
 *
 * @summary Object-API content search with ordered, capped, continuable pages and a regex watchdog
 */

import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import type { Limits } from "./config.js";
import { DomainError, errorMessage } from "./errors.js";
import { compileGlob } from "./glob.js";
import type { ObjectClient, OperationBudget, RangeRead } from "./object-client.js";
import { absoluteFromKey, type WorkspacePath } from "./paths.js";
import { GREP_EMPTY_MATCHES, renderGrepRestart, renderUnsearchedFile } from "./response-text.js";
import { resultBytes as renderedBytes, textBytes } from "./result-budget.js";
import { type ScanState, startScan, TreeScan } from "./tree-scan.js";

/** Files fetched at once. */
export const GREP_CONCURRENCY = 16;
/** Files up to this size are fetched whole; larger ones are searched in ranges. */
export const GREP_FILE_BYTES = 1_048_576;
/** Bytes of one ranged read of a large file. */
export const GREP_RANGE_BYTES = 1_048_576;
/** A longer line is not searched; the lines after it are, and the file is named. */
export const GREP_LINE_BYTES = 1_048_576;
/** Bytes of each anchor that confirms growth as an append: the file's first bytes, and those before the search's position. */
export const GREP_ANCHOR_BYTES = 4096;
/** Files named in a page's unsearched report; the count covers the rest. */
export const GREP_UNSEARCHED_LISTED = 10;
/** No new fetch starts once a call has started fetching this many bytes. */
export const GREP_BYTES_PER_CALL = 64 * 1024 * 1024;
/** Characters of a match line kept around its first match. */
export const GREP_LINE_CHARS = 240;
/** Leading bytes checked for NUL to tell a binary file. */
export const GREP_SNIFF_BYTES = 8192;
/** Entries taken from the scan ahead of the one being matched; bounds memory and the continuation state. */
const LOOKAHEAD_ENTRIES = 64;
/**
 * See `PAGE_RESERVE_MS` in files.ts: no new request starts with less budget than this once a page has
 * progress. A listing counts as progress here, so a budget configured below three times this keeps a
 * third of itself instead, leaving room to fetch after the first listing.
 */
const PAGE_RESERVE_MS = 5_000;
/** Reserve for a continuation token when sizing a page; sealed tokens are much shorter. */
const TOKEN_PLACEHOLDER = "x".repeat(256);
const NEWLINE = 0x0a;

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
  /** Where a large file searched in ranges resumes reading; null to read the file from its start. */
  offset: RangeOffset | null;
  /** Files named as not searched in full on this and earlier pages, so no later page reads as complete. */
  unsearched: number;
}

/** A resume position inside a file searched in ranges. */
export interface RangeOffset {
  /** Byte to read from: the start of line `line`, or a byte inside it when `skipping`. */
  byte: number;
  /** Number of the line at `byte`. */
  line: number;
  /** `byte` is inside a line over {@link GREP_LINE_BYTES}, whose rest is dropped. */
  skipping: boolean;
  /** The file's size when its search began: the search ends there, and growth past it is an append. */
  sizeBytes: number | null;
  /** The largest size seen past `sizeBytes`, or null when the file has not grown. */
  grownTo: number | null;
  /** Fingerprints of bytes already searched, re-read to confirm that growth is an append; null before the first read. */
  anchors: Anchors | null;
}

/**
 * SHA-256 fingerprints of two runs of bytes a search has read: the file's
 * first bytes and the bytes just before how far it has read. A file that grew
 * is taken as appended to only when both still hold. A rewrite that keeps both
 * runs intact, changing only bytes between them, is not detected.
 */
export interface Anchors {
  headBytes: number;
  head: string;
  /** Offset just after the tail run. */
  tailEnd: number;
  tailBytes: number;
  tail: string;
}

/**
 * A file not searched in full: a line over {@link GREP_LINE_BYTES} was
 * skipped, the file changed in place on every read, or it grew during the
 * search and was searched up to the size first seen.
 */
export type UnsearchedFile =
  | { path: string; reason: "longLine" | "changed" }
  | { path: string; reason: "grew"; searchedBytes: number; sizeBytes: number };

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

/** A queued entry: classified by its listed size, and fetched ahead when it is read whole. */
interface QueueItem {
  entry: PendingEntry;
  kind: "empty" | "ranged" | "candidate";
  fetch?: Promise<FetchOutcome>;
}

/** Where the next page resumes within the queue's first entry. */
interface Resume {
  line: number;
  etag: string | null;
  offset: RangeOffset | null;
}

/**
 * How a file searched in ranges ended for this page: done with, or the page
 * stopped inside it or after its last line, with where to resume.
 */
type RangedEnd = { kind: "finished" } | { kind: "stopped" | "stoppedAtEnd"; resume: Resume };

const FRESH: Resume = Object.freeze({ line: 1, etag: null, offset: null });
const START: RangeOffset = Object.freeze({
  byte: 0,
  line: 1,
  skipping: false,
  sizeBytes: null,
  grownTo: null,
  anchors: null,
});

/** What one page has done so far, shared by its listing, fetching and matching steps. */
interface PageRun {
  /** Anything was listed, searched or skipped: the page may now stop at the reserve. */
  progress: boolean;
  /** A match call finished, so a later stall is not the pattern's fault alone. */
  matched: boolean;
  /** Bytes of every fetch and ranged read started, against the per-call cap. */
  startedBytes: number;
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
    const page = new GrepPage(query, directory, this.limits.resultBytes, resumed?.unsearched ?? 0);
    // A fresh search of a subdirectory proves its root once: any key beneath it is proof.
    let rootProven = resumed !== undefined || directory.key === "";
    const queue: QueueItem[] = (resumed?.pending ?? []).map(classify);
    let resume: Resume =
      resumed === undefined ? FRESH : { line: resumed.resumeLine, etag: resumed.etag, offset: resumed.offset };
    const run: PageRun = { progress: false, matched: false, startedBytes: 0 };
    let scanDone = false;

    /**
     * No new request starts once the page has progress and the budget is down to its reserve.
     *
     * @returns Whether another listing or fetch may start
     */
    const reserveMs = Math.min(PAGE_RESERVE_MS, budget.totalMs / 3);
    const mayRequest = (): boolean => !(run.progress && budget.remainingMs() < reserveMs);
    // Keep up to GREP_CONCURRENCY unconsumed fetches running, in key order.
    const startFetches = (): void => {
      let inFlight = 0;
      for (const item of queue) {
        if (item.kind !== "candidate") continue;
        if (item.fetch !== undefined) {
          inFlight++;
        } else {
          if (inFlight >= GREP_CONCURRENCY || !mayRequest() || run.startedBytes >= GREP_BYTES_PER_CALL) return;
          run.startedBytes += item.entry.sizeBytes;
          item.fetch = this.fetch(item.entry.key, budget);
          inFlight++;
        }
      }
    };
    /**
     * Take entries from the scan until the lookahead holds enough candidates
     * to keep the fetch window full, listing as needed. A listing is progress,
     * as in glob, so a slow listing of entries that `include` rejects ends the
     * page at the reserve with a token instead of running out of time.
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
          let received: number;
          try {
            received = await scan.fetch(budget);
          } catch (error) {
            if (run.progress && isTimeout(error)) return false;
            throw error;
          }
          if (!rootProven) {
            if (received === 0) await this.host.verifyRoot(directory, budget);
            rootProven = true;
          }
          run.progress = true;
          continue;
        }
        scan.take();
        if (next.key.endsWith("/") || next.sizeBytes === null) continue;
        if (include !== null && !include.matches(next.key.slice(base.length))) continue;
        queue.push(classify({ key: next.key, sizeBytes: next.sizeBytes }));
      }
      return true;
    };
    /** The queue's first file is done: move on to the next one at its first line. */
    const next = (): void => {
      queue.shift();
      resume = FRESH;
      run.progress = true;
    };
    /**
     * The page stopped in or at the end of the first file: when the match
     * limit fell on that file's last match and nothing else remains, the
     * search is complete after all.
     *
     * @param fileDone - Whether the stop came after the file's last line
     */
    const stopAt = async (fileDone: boolean): Promise<void> => {
      page.filesScanned++;
      run.progress = true;
      if (!fileDone) return;
      next();
      if (page.stoppedBy === "matchLimit" && queue.length === 0 && (await this.scanFinished(scan, budget, mayRequest)))
        page.stoppedBy = null;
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
        if (head.kind === "empty") {
          page.skip("empty");
          next();
          continue;
        }
        let outcome: FetchOutcome | null = null;
        if (head.kind === "candidate") {
          if (head.fetch === undefined) {
            page.stop(run.startedBytes >= GREP_BYTES_PER_CALL ? "bytesLimit" : "budget");
            break;
          }
          outcome = await head.fetch;
          if (outcome.kind === "failed") {
            if (run.progress && isTimeout(outcome.error)) {
              page.stop("budget");
              break;
            }
            throw outcome.error;
          }
          if (outcome.kind === "gone" || outcome.kind === "special") {
            // Removed since it was listed: nothing to search. Not a regular file: skipped.
            if (outcome.kind === "special") page.skip("empty");
            next();
            continue;
          }
        }
        if (outcome === null || outcome.kind === "tooLarge") {
          // Over the whole-file limit when listed, or grown past it since.
          const ranged = await this.searchRanged(head.entry, resume, { page, matcher, budget, run, mayRequest });
          if (ranged.kind === "finished") {
            next();
            continue;
          }
          resume = ranged.resume;
          await stopAt(ranged.kind === "stoppedAtEnd");
          break;
        }
        const path = absoluteFromKey(head.entry.key);
        const lines = textLines(outcome.bytes);
        page.read(outcome.bytes.byteLength);
        if (lines === null) {
          page.skip("binary");
          next();
          continue;
        }
        if (resume.line > 1 && outcome.etag !== resume.etag) {
          page.restarted(path);
          resume = FRESH;
        }
        const matched = await this.matchFile(matcher, lines, resume.line, path, { budget, run });
        if (matched === null) {
          page.stop("budget");
          resume = { line: resume.line, etag: outcome.etag, offset: null };
          break;
        }
        const stoppedAt = page.add(path, lines, matched);
        if (stoppedAt !== null) {
          resume = { line: stoppedAt, etag: outcome.etag, offset: null };
          await stopAt(stoppedAt > lines.length);
          break;
        }
        page.filesScanned++;
        next();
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
            offset: resume.offset,
            unsearched: page.unsearchedTotal,
          };
    return { result: page.result(this.host.excludedReport(scan.excluded)), state };
  }

  /**
   * Match a run of lines, telling a slow pattern from a slow page: a stall is
   * the pattern's fault only when it ran for at least half the call's budget
   * and nothing else on the page finished matching; otherwise the page stops
   * and the next one gives the same lines the whole budget.
   *
   * @param matcher - The call's matcher
   * @param lines - Lines to match
   * @param fromLine - First line of `lines` to match, from 1
   * @param path - The file's absolute path, for the error
   * @param context - The call's budget and page bookkeeping
   * @param context.budget - The call's operation budget
   * @param context.run - What the page has done so far
   * @returns The matches, or null when the page must stop for time
   * @throws {DomainError} INVALID_PATTERN when the pattern alone used half the budget without finishing
   */
  private async matchFile(
    matcher: Matcher,
    lines: readonly string[],
    fromLine: number,
    path: string,
    context: { budget: OperationBudget; run: PageRun },
  ): Promise<Found[] | null> {
    const { budget, run } = context;
    try {
      const found = await matcher.match(lines, fromLine, budget);
      run.matched = true;
      return found;
    } catch (error) {
      if (!(error instanceof Stalled)) throw error;
      if (!run.matched && error.ranMs >= budget.totalMs / 2)
        throw new DomainError(
          "INVALID_PATTERN",
          `The pattern did not finish on ${path} within the ${Math.round(budget.totalMs / 1000)}-second time budget.`,
          { recovery: "Simplify the regular expression, narrow the search with include, or search literally." },
        );
      return null;
    }
  }

  /**
   * Search a file over the whole-file limit in bounded ranges, carrying the
   * unfinished last line of each range into the next and numbering lines
   * across them. Every range must carry the ETag of the first: a file that
   * changes is searched again from line 1 with this page's matches from it
   * withdrawn, and named as unsearched if it changes again. A line over
   * {@link GREP_LINE_BYTES} is dropped and the file named; the lines after it
   * are searched.
   *
   * @param entry - The file
   * @param resumed - Where the previous page stopped in it, or a fresh start
   * @param context - The page being built and the call's matcher, budget and bookkeeping
   * @param context.page - The page being built
   * @param context.matcher - The call's matcher
   * @param context.budget - The call's operation budget
   * @param context.run - What the page has done so far
   * @param context.mayRequest - Whether the budget still allows a request
   * @returns How the file ended for this page, and where to resume when the page stopped in it
   * @throws {DomainError} INVALID_PATTERN for a pattern that stalls; provider errors other than a timeout after progress
   */
  private async searchRanged(
    entry: PendingEntry,
    resumed: Resume,
    context: { page: GrepPage; matcher: Matcher; budget: OperationBudget; run: PageRun; mayRequest: () => boolean },
  ): Promise<RangedEnd> {
    const { page, matcher, budget, run, mayRequest } = context;
    const path = absoluteFromKey(entry.key);
    let from: RangeOffset = resumed.offset ?? START;
    // Lines before this one were reported by an earlier page.
    let reportFrom = resumed.offset === null ? 1 : resumed.line;
    // A file read whole on an earlier page and stopped in has grown past the whole-file limit: its lines are
    // searched again from line 1, and the page says so rather than repeat them silently.
    if (resumed.offset === null && resumed.line > 1) page.restarted(path);
    const mark = page.mark();
    let expected = resumed.offset === null ? null : resumed.etag;
    let changes = 0;
    pass: for (;;) {
      let longLine = false;
      let anchors = from.anchors;
      // The size and ETag last confirmed as an append; any other grown version is checked again.
      let confirmed = null as { sizeBytes: number; etag: string | null } | null;
      let position = from.byte;
      let line = from.line;
      let skipping = from.skipping;
      let carry: Uint8Array = new Uint8Array();
      let etag = expected;
      let total: number | null = from.sizeBytes;
      let grownTo = from.grownTo;
      let first = true;
      /**
       * Name the file as grown once its search reaches the size first seen, if it grew meanwhile.
       *
       * @param searched - The size first seen, where the search ended
       */
      const reportGrowth = (searched: number): void => {
        if (grownTo !== null) page.unsearched({ path, reason: "grew", searchedBytes: searched, sizeBytes: grownTo });
      };
      const stopped = (kind: "stopped" | "stoppedAtEnd" = "stopped", at = Math.max(reportFrom, line)) => ({
        kind,
        resume: {
          line: at,
          etag,
          offset: {
            byte: skipping ? position : position - carry.byteLength,
            line,
            skipping,
            sizeBytes: total,
            grownTo,
            anchors,
          },
        },
      });
      for (;;) {
        if (total !== null && position >= total) {
          page.filesScanned++;
          reportGrowth(total);
          return { kind: "finished" };
        }
        if (run.startedBytes >= GREP_BYTES_PER_CALL) {
          page.stop("bytesLimit");
          return stopped();
        }
        if (!mayRequest()) {
          page.stop("budget");
          return stopped();
        }
        const end = Math.max(position + 1, Math.min(total ?? Number.POSITIVE_INFINITY, position + GREP_RANGE_BYTES));
        run.startedBytes += end - position;
        let read: RangeRead;
        try {
          read = await this.objects.readSlice(entry.key, position, end, budget);
        } catch (error) {
          if (error instanceof DomainError && error.code === "UNSUPPORTED_FILE_TYPE") {
            page.rollback(mark);
            page.skip("empty");
            return { kind: "finished" };
          }
          if (run.progress && isTimeout(error)) {
            page.stop("budget");
            return stopped();
          }
          throw error;
        }
        if (read.kind === "notFound") {
          // Removed while it was searched: nothing of it is reported.
          page.rollback(mark);
          return { kind: "finished" };
        }
        page.read(read.bytes.byteLength);
        // Growth past the size first seen is an append, as in a log a command is writing: the search ends at
        // that size, with ranges bounded by it, and names the file as grown. A file that shrank, or changed
        // without growing, has no such reading.
        let grew = total !== null && read.totalBytes > total && read.bytes.byteLength === end - position;
        const unconfirmed: boolean =
          confirmed === null || confirmed.sizeBytes !== read.totalBytes || confirmed.etag !== read.metadata.etag;
        if (grew && unconfirmed) {
          // A longer rewrite, such as a rerun of `cmd > out.log`, also grows, and can land after an append was
          // confirmed: every grown version is trusted only while the bytes already searched are still there.
          let holds: boolean;
          try {
            holds = anchors !== null && (await this.anchorsHold(entry.key, anchors, { page, run, budget }));
          } catch (error) {
            if (run.progress && isTimeout(error)) {
              page.stop("budget");
              return stopped();
            }
            throw error;
          }
          confirmed = holds ? { sizeBytes: read.totalBytes, etag: read.metadata.etag } : null;
          grew = holds;
        }
        if (grew) grownTo = Math.max(grownTo ?? 0, read.totalBytes);
        const moved =
          !grew &&
          ((etag !== null && read.metadata.etag !== etag) ||
            (total !== null && read.totalBytes !== total) ||
            (read.bytes.byteLength === 0 && position < read.totalBytes) ||
            read.totalBytes < position);
        if (moved) {
          page.rollback(mark);
          // A change since an earlier page restarts the file; a change within this page counts against it.
          if (!(first && expected !== null) && ++changes > 1) {
            page.unsearched({ path, reason: "changed" });
            return { kind: "finished" };
          }
          page.restarted(path);
          from = START;
          reportFrom = 1;
          expected = null;
          continue pass;
        }
        const size = grew && total !== null ? total : read.totalBytes;
        if (!grew) etag = read.metadata.etag;
        total = size;
        position += read.bytes.byteLength;
        let bytes = read.bytes;
        anchors = advanceAnchors(anchors, read.bytes, position);
        if (first && from.byte === 0 && bytes.subarray(0, GREP_SNIFF_BYTES).includes(0)) {
          page.rollback(mark);
          page.skip("binary");
          return { kind: "finished" };
        }
        first = false;
        if (!skipping && carry.byteLength > 0) {
          // The line carried over is too long once it reaches past the limit in this range.
          const newline = bytes.indexOf(NEWLINE);
          if (carry.byteLength + (newline === -1 ? bytes.byteLength : newline) > GREP_LINE_BYTES) {
            if (!longLine) page.unsearched({ path, reason: "longLine" });
            longLine = true;
            carry = new Uint8Array();
            skipping = true;
          }
        }
        if (skipping) {
          const newline = bytes.indexOf(NEWLINE);
          if (newline === -1) continue;
          bytes = bytes.subarray(newline + 1);
          line++;
          skipping = false;
        }
        const buffer = concat(carry, bytes);
        const final = position >= size;
        const cut = final ? buffer.byteLength : buffer.lastIndexOf(NEWLINE) + 1;
        if (cut === 0) {
          carry = buffer;
          if (carry.byteLength > GREP_LINE_BYTES) {
            if (!longLine) page.unsearched({ path, reason: "longLine" });
            longLine = true;
            carry = new Uint8Array();
            skipping = true;
          }
          continue;
        }
        const lines = decodeLines(buffer.subarray(0, cut));
        if (lines === null) {
          page.rollback(mark);
          page.skip("binary");
          return { kind: "finished" };
        }
        carry = buffer.slice(cut);
        const portionStart = line;
        const portionEnd = line + lines.length - 1;
        const startAt = Math.max(1, reportFrom - portionStart + 1);
        const local = await this.matchFile(matcher, lines, startAt, path, { budget, run });
        if (local === null) {
          // Resume at the start of this portion.
          carry = concat(buffer.subarray(0, cut), carry);
          page.stop("budget");
          return stopped();
        }
        run.progress = true;
        const found: Found[] = local.map(([at, index, length]) => [at + portionStart - 1, index, length]);
        const stoppedAt = page.add(path, lines, found, portionStart);
        if (stoppedAt !== null) {
          if (stoppedAt > portionEnd && final) {
            reportGrowth(size);
            return stopped("stoppedAtEnd", stoppedAt);
          }
          if (stoppedAt > portionEnd) {
            line = portionEnd + 1;
            return stopped("stopped", stoppedAt);
          }
          carry = concat(buffer.subarray(0, cut), carry);
          return stopped("stopped", stoppedAt);
        }
        line = portionEnd + 1;
      }
    }
  }

  /**
   * Whether both anchors still hold: each run re-read with a bounded GET has
   * its recorded length and fingerprint.
   *
   * @param key - Object key of the file
   * @param anchors - The fingerprints recorded while searching it
   * @param context - The page, its bookkeeping and the call's budget
   * @param context.page - The page, which counts the bytes read
   * @param context.run - The page's bookkeeping, which counts the bytes started
   * @param context.budget - The call's operation budget
   * @returns True when the file still starts and continues up to the tail anchor as it did
   */
  private async anchorsHold(
    key: string,
    anchors: Anchors,
    context: { page: GrepPage; run: PageRun; budget: OperationBudget },
  ): Promise<boolean> {
    for (const [start, bytes, fingerprint] of [
      [0, anchors.headBytes, anchors.head],
      [anchors.tailEnd - anchors.tailBytes, anchors.tailBytes, anchors.tail],
    ] as const) {
      if (bytes === 0) continue;
      context.run.startedBytes += bytes;
      const read = await this.objects.readSlice(key, start, start + bytes, context.budget);
      if (read.kind === "notFound") return false;
      context.page.read(read.bytes.byteLength);
      if (read.bytes.byteLength !== bytes || digest(read.bytes) !== fingerprint) return false;
    }
    return true;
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
  if (entry.sizeBytes > GREP_FILE_BYTES) return { entry, kind: "ranged" };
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
  return decodeLines(bytes);
}

/**
 * Whole lines decoded strictly, or null when the bytes are not valid UTF-8.
 *
 * @param bytes - Bytes that end at a line break or at the end of the file
 * @returns Lines without their line breaks, or null
 */
function decodeLines(bytes: Uint8Array): string[] | null {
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

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("base64url");
}

/**
 * The anchors after one more range was read: the head from the file's first
 * range, and the tail as the last {@link GREP_ANCHOR_BYTES} read, extended
 * from the previous tail when the range is shorter.
 *
 * @param anchors - Anchors before this range, or null before the file's first
 * @param bytes - The range just read
 * @param end - Offset just after it
 * @returns The anchors including this range
 */
function advanceAnchors(anchors: Anchors | null, bytes: Uint8Array, end: number): Anchors {
  const start = end - bytes.byteLength;
  const head =
    anchors ??
    (() => {
      const run = bytes.subarray(0, Math.min(GREP_ANCHOR_BYTES, bytes.byteLength));
      return { headBytes: run.byteLength, head: digest(run) };
    })();
  if (bytes.byteLength >= GREP_ANCHOR_BYTES || anchors === null || anchors.tailEnd !== start) {
    const run = bytes.subarray(Math.max(0, bytes.byteLength - GREP_ANCHOR_BYTES));
    return { headBytes: head.headBytes, head: head.head, tailEnd: end, tailBytes: run.byteLength, tail: digest(run) };
  }
  // A range shorter than an anchor: its fingerprint must cover earlier bytes this call no longer holds, so
  // the tail stays where it was, still bytes the search read.
  return anchors;
}

function isTimeout(error: unknown): boolean {
  return error instanceof DomainError && error.code === "FILE_OPERATION_TIMEOUT";
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.byteLength === 0) return right;
  const joined = new Uint8Array(left.byteLength + right.byteLength);
  joined.set(left);
  joined.set(right, left.byteLength);
  return joined;
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

/** What a page held at one point, so a file's additions can be withdrawn. */
interface PageMark {
  matches: number;
  usedBytes: number;
  unsearchedCount: number;
  unsearchedListed: number;
}

/** The page being built: matches within the limit and the result byte budget, and what was scanned. */
class GrepPage {
  readonly matches: GrepMatch[] = [];
  readonly skipped = { binary: 0, empty: 0 };
  private unsearchedCount = 0;
  private readonly unsearchedFiles: UnsearchedFile[] = [];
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
    /** Files earlier pages named as not searched in full. */
    private readonly unsearchedEarlier: number,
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
    if (this.restartedFile !== null) this.budgetBytes += textBytes(renderGrepRestart(this.restartedFile)) + 1;
    this.restartedFile = path;
    this.budgetBytes -= textBytes(renderGrepRestart(path)) + 1;
  }

  /**
   * Name a file that was not searched in full, while its line fits; the count covers every one.
   *
   * @param file - The file and why part or all of it was not searched
   */
  unsearched(file: UnsearchedFile): void {
    this.unsearchedCount++;
    if (this.unsearchedFiles.length >= GREP_UNSEARCHED_LISTED) return;
    const cost = textBytes(renderUnsearchedFile(file)) + 1;
    if (this.usedBytes + cost > this.budgetBytes) return;
    this.unsearchedFiles.push(file);
    this.budgetBytes -= cost;
  }

  /**
   * Files named as not searched in full on this page and every earlier one.
   *
   * @returns The count a continuation token carries forward
   */
  get unsearchedTotal(): number {
    return this.unsearchedEarlier + this.unsearchedCount;
  }

  /**
   * Where the page's matches and unsearched report end, to withdraw what a
   * file added if it must be searched again.
   *
   * @returns The current matches, unsearched entries and the bytes they use
   */
  mark(): PageMark {
    return {
      matches: this.matches.length,
      usedBytes: this.usedBytes,
      unsearchedCount: this.unsearchedCount,
      unsearchedListed: this.unsearchedFiles.length,
    };
  }

  rollback(mark: PageMark): void {
    this.matches.length = mark.matches;
    this.usedBytes = mark.usedBytes;
    this.unsearchedCount = mark.unsearchedCount;
    // Withdrawn names give back the room they took; a restart line, which stays, keeps its share.
    for (const file of this.unsearchedFiles.splice(mark.unsearchedListed))
      this.budgetBytes += textBytes(renderUnsearchedFile(file)) + 1;
  }

  /**
   * Add a file's matches in line order until the limit or the byte budget stops the page.
   *
   * @param path - The file's absolute path
   * @param lines - The file's lines
   * @param found - Its matches from the resume line on
   * @param firstLine - Number of `lines[0]` in the file
   * @returns The line to resume at when the page stopped in this file (past the last line when nothing in it remains), or null
   * @throws {DomainError} RESOURCE_UNAVAILABLE when the first match alone cannot fit the result
   */
  add(path: string, lines: readonly string[], found: readonly Found[], firstLine = 1): number | null {
    for (const [line, index, length] of found) {
      if (this.matches.length >= this.query.limit) {
        this.stoppedBy = "matchLimit";
        return line;
      }
      const shown = cutLine(lines[line - firstLine] ?? "", { index, length });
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
      ...(this.unsearchedTotal === 0
        ? {}
        : {
            unsearched: {
              count: this.unsearchedTotal,
              earlier: this.unsearchedEarlier,
              files: this.unsearchedFiles.map((file) => ({ ...file })),
            },
          }),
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
      ...(["matchLimit", "resultBytes", "budget", "bytesLimit", null] as const).map((stoppedBy) =>
        renderedBytes({
          ...this.skeleton(),
          matches: [],
          filesScanned: placeholder,
          bytesRead: placeholder,
          skipped: { binary: placeholder, empty: placeholder },
          unsearched: { count: placeholder, earlier: placeholder, files: [] },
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
class Stalled extends Error {
  /**
   * Record how long the pattern ran, so a stall is blamed on it only when it had a fair share of the budget.
   *
   * @param ranMs - How long the worker ran on the lines before it was stopped
   */
  constructor(readonly ranMs: number) {
    super("The regular expression did not finish within the budget.");
  }
}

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
      const started = Date.now();
      const timer = setTimeout(
        () => {
          settle();
          this.close();
          reject(new Stalled(Date.now() - started));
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

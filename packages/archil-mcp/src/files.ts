/**
 * The eight native file tools: read_file, write_file, edit_file, delete_files,
 * list_files, stat_file, glob and grep. None of them launches compute; every request
 * addresses the configured disk's object API through one path policy. The
 * delete loop lives in `delete.ts` and the grep search loop in `grep.ts`, which this class lends its root check,
 * exclusion matching and result fit.
 *
 * Each call runs inside one operation budget shared by all of its native
 * requests. Text reads return a page of lines within the plain-text result
 * byte budget. List and glob pages stop at the entry limit or the rendered
 * result byte bound, whichever comes first, and keep their scan position in bounded
 * continuation state. Recursive listings and globs leave excluded directory
 * subtrees out without reading them (see `tree-scan.ts`).
 *
 * @summary The eight native file tools over the disk's object API with budgeted, paged results
 */

import { createHash } from "node:crypto";
import { type HolderReport, renderHolders } from "./checkout.js";
import type { Limits } from "./config.js";
import { Deletion, type DeletionOutcome, type DeletionTarget } from "./delete.js";
import { applyEdits, type TextEdit } from "./edit.js";
import { DomainError, ERROR_DETAIL_BYTES, errorMessage } from "./errors.js";
import { compileGlob } from "./glob.js";
import { Grep, type GrepState } from "./grep.js";
import { type LinePage, LinePager } from "./line-pages.js";
import type { Logger } from "./logging.js";
import { md5Hex, type ObjectClient, type OperationBudget, type WriteContext } from "./object-client.js";
import { absoluteFromKey, isReserved, resolveWorkspacePath, type WorkspacePath } from "./paths.js";
import {
  GLOB_EMPTY_PATHS,
  GLOB_PATHS_HEADER,
  GLOB_SPECIAL_SUFFIX,
  LIST_EMPTY_ENTRY,
  renderFileEntryLine,
} from "./response-text.js";
import { resultBytes as renderedBytes, textBytes } from "./result-budget.js";
import { type TailWindow, tailPage } from "./tail-pages.js";
import { ContinuationStore, type TokenCodec } from "./tokens.js";
import { type ScanEntry, type ScanState, startScan, TreeScan } from "./tree-scan.js";

export interface FileEntry {
  path: string;
  /** `special` is a 0-byte entry the object API refused to read: a symbolic link or special file. */
  kind: "directory" | "file" | "special";
  sizeBytes: number | null;
  lastModified: string | null;
}

interface ImmediateState {
  kind: "list";
  providerToken: string | null;
  /** Entries already fetched from the provider but not yet returned. */
  buffered: FileEntry[];
  /** Whether the provider has more pages after `providerToken`'s predecessor. */
  exhausted: boolean;
}

interface RecursiveState {
  kind: "tree";
  scan: ScanState;
}

interface GlobState {
  kind: "glob";
  scan: ScanState;
}

interface Base64State {
  kind: "base64";
  offset: number;
  etag: string | null;
  totalBytes: number | null;
}

type ContinuationState = ImmediateState | RecursiveState | GlobState | Base64State | GrepState;

/** Continuation state bounds for list_files and glob together. */
export const CONTINUATION_LIMITS = Object.freeze({
  maxTokens: 128,
  maxBytes: 64 * 1024 * 1024,
  idleMs: 15 * 60 * 1000,
});

/** Lines a text read returns by default. */
export const DEFAULT_LINE_LIMIT = 2000;
/** Reserve for a continuation token when sizing a page; sealed tokens are much shorter. */
const TOKEN_PLACEHOLDER = "x".repeat(256);
/** A text read never streams further into a file than this to reach its page. */
export const TEXT_SCAN_BYTES = 64 * 1024 * 1024;
/** Excluded directories named in one page's `excluded` report. */
const EXCLUDED_REPORTED = 20;
/**
 * HEAD probes one listing or glob page may make to tell a 0-byte entry that
 * is a symbolic link or special file from an empty file. A page ends before
 * the first 0-byte entry it has no probe left for, so it never shows an
 * unverified entry.
 */
export const SPECIAL_PROBES_PER_PAGE = 64;

/**
 * Stop paginating once less than this much of the operation budget remains and
 * the page already has progress to return, so a slow provider yields a
 * continuable page instead of discarding completed work.
 */
const PAGE_RESERVE_MS = 5_000;

/** The first pause before retrying a write that met a checkout; later pauses double. */
const CONFLICT_FIRST_PAUSE_MS = 1_000;
/** The longest pause between retries of a write that met a checkout. */
const CONFLICT_MAX_PAUSE_MS = 4_000;
/** A retry starts only with at least this long left before the call's deadline. */
const CONFLICT_RETRY_RESERVE_MS = 10_000;
/** The longest a waiting write runs in total, the `checkoutWaitSeconds` maximum; past 40 s of wait the reserve caps it. */
const CONFLICT_WAIT_LIMIT_MS = 50_000;

/** A write attempt's PUT met a checkout (`DELEGATION_CONFLICT`), so nothing landed and the attempt may run again. */
class PutConflict extends Error {
  override readonly name = "PutConflict";

  constructor(readonly conflict: DomainError) {
    super(conflict.message);
  }
}

/**
 * Await a PUT, marking a checkout conflict as retryable. A conflict from a
 * read is not marked, so only the write's refusal is waited out.
 *
 * @param put - The PUT in flight
 * @returns Its result
 * @throws {PutConflict} When the PUT failed with DELEGATION_CONFLICT
 * @throws {unknown} Any other failure, unchanged
 */
async function putOrConflict<T>(put: Promise<T>): Promise<T> {
  try {
    return await put;
  } catch (error) {
    if (error instanceof DomainError && error.code === "DELEGATION_CONFLICT") throw new PutConflict(error);
    throw error;
  }
}

/**
 * Wait, stopping early when `signal` aborts.
 *
 * @param ms - Milliseconds to wait
 * @param signal - Cancellation that ends the wait early
 * @returns Resolves after the wait
 * @throws {Error} When the signal aborts, before or during the wait
 */
function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error("cancelled"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Mode an edited file gets when the caller gives none and it is not a script: 0644. */
const DEFAULT_MODE = 0o644;
/** Mode an edited file gets when the caller gives none and its text begins with `#!`: 0755. */
const SCRIPT_MODE = 0o755;

export interface FileToolOptions {
  continuation?: { maxTokens: number; maxBytes: number; idleMs: number };
  now?: () => number;
  /** Receives `file.conflict_wait` when a write waited behind a checkout. */
  logger?: Logger;
  /** Sleep between conflict retries; defaults to a timer that the request's signal cancels. For tests. */
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
  /**
   * Who holds a checkout over a path, so a final write conflict can name
   * them; undefined, a rejection or no answer within {@link HOLDER_LOOKUP_MS}
   * leaves the conflict naming "another client".
   */
  describeHolders?: (absolutePath: string) => Promise<HolderReport | undefined>;
}

/** Longest a final write conflict waits for {@link FileToolOptions.describeHolders}. */
export const HOLDER_LOOKUP_MS = 3000;
/** Most holders a write conflict names before counting the rest. */
const CONFLICT_HOLDERS_SHOWN = 5;
/** Characters of the caller's path a conflict message repeats before abbreviating it. */
const CONFLICT_PATH_CHARS = 200;

/** Paths `delete_files` checks at once before it deletes anything. */
const DELETE_CHECKS = 16;
/** Most paths each list of a `delete_files` result names. */
const DELETE_PATHS_SHOWN = 20;

export class FileTools {
  /** One store for both tools, so they share the token, byte and idle bounds. */
  private readonly continuations: ContinuationStore<ContinuationState>;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
  private readonly logger: Logger | undefined;
  private readonly describeHolders: FileToolOptions["describeHolders"];

  constructor(
    private readonly objects: ObjectClient,
    private readonly limits: Limits,
    codec: TokenCodec,
    options: FileToolOptions = {},
  ) {
    this.continuations = new ContinuationStore<ContinuationState>(codec, {
      ...(options.continuation ?? CONTINUATION_LIMITS),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? abortableSleep;
    this.describeHolders = options.describeHolders;
    this.logger = options.logger;
  }

  async readFile(input: {
    path: string;
    encoding: "utf8" | "base64";
    from?: "start" | "end" | undefined;
    beforeByte?: number | undefined;
    offset?: number | undefined;
    limit?: number | undefined;
    lineNumbers?: boolean | undefined;
    lineCharOffset?: number | undefined;
    continuationToken?: string | undefined;
  }): Promise<Record<string, unknown>> {
    const path = resolveWorkspacePath(input.path);
    if (path.key === "") throw isDirectory(path);
    const budget = this.objects.budget();
    // A trailing slash asks for a directory, which is never readable as a file.
    if (input.path.endsWith("/")) {
      await this.requireDirectory(path, budget, true);
      throw isDirectory(path);
    }
    if (input.encoding === "base64") return this.readBase64(path, input.continuationToken, budget);
    if (input.from === "end")
      return this.readTail(path, {
        limit: input.limit ?? DEFAULT_LINE_LIMIT,
        lineNumbers: input.lineNumbers ?? false,
        beforeByte: input.beforeByte,
        budget,
      });
    const options = {
      offset: input.offset ?? 1,
      lineCharOffset: input.lineCharOffset ?? 0,
      limit: input.limit ?? DEFAULT_LINE_LIMIT,
      lineNumbers: input.lineNumbers ?? false,
      budgetBytes: textContentBudget(this.limits.resultBytes, path.absolute),
      subject: path.absolute,
    };
    const read = await this.objects.readStream(path.key, budget, (declared) => {
      const pager = new LinePager(options);
      // A file beyond the read limit is read only as far as its page; a smaller one is read whole, to count its lines.
      const large = declared === null || declared > this.limits.fileBytes;
      // Only a whole read of a declared size within the limit yields the guard value; nothing partial passes as one.
      const hash = large ? null : new ContentHash(declared ?? 0);
      return {
        write: (chunk: Uint8Array): boolean => {
          pager.write(chunk);
          hash?.update(chunk);
          if (pager.bytesRead >= TEXT_SCAN_BYTES) return false;
          return !(large && pager.settled);
        },
        finish: (complete: boolean): { page: LinePage; contentMd5: string | null } => ({
          page: pager.finish(complete),
          contentMd5: complete ? (hash?.digest() ?? null) : null,
        }),
      };
    });
    if (read.kind === "notFound") throw await this.missingFile(path, budget);
    const page = read.value.page;
    const { contentMd5 } = read.value;
    if (page.endLine < page.startLine && page.totalLines === null)
      throw new DomainError(
        "FILE_TOO_LARGE",
        `Line ${page.startLine} of ${path.absolute} is not within the first ${TEXT_SCAN_BYTES} bytes that a read scans.`,
        { recovery: 'Read the end with from "end", then page back with beforeByte.' },
      );
    const result = {
      resultKind: "file",
      path: path.absolute,
      encoding: "utf8",
      content: page.content,
      sizeBytes: read.sizeBytes,
      etag: read.metadata.etag,
      lastModified: read.metadata.lastModified,
      startLine: page.startLine,
      endLine: page.endLine,
      totalLines: page.totalLines,
      truncated: page.truncated,
      ...(contentMd5 === null ? {} : { contentMd5 }),
      ...(page.nextOffset === null ? {} : { nextOffset: page.nextOffset }),
      ...(page.nextLineCharOffset === null ? {} : { nextLineCharOffset: page.nextLineCharOffset }),
      ...(page.cutLine === null ? {} : { cutLine: page.cutLine }),
    };
    return this.assertFits(result);
  }

  /**
   * Create or replace a file with one settled PUT, optionally only while its
   * content is still the content the caller last read.
   *
   * @param input - Validated write_file arguments
   * @param input.path - Destination file
   * @param input.content - Complete new content in `encoding`
   * @param input.encoding - How `content` is encoded
   * @param input.mode - Permission bits for the written file
   * @param input.expectedEtag - Content MD5 the file must still have; omitted writes unguarded
   * @param input.checkoutWaitSeconds - How long to retry while a checkout holds the path; 0 or omitted fails at once
   * @param signal - The request's cancellation, which stops a conflict wait
   * @returns The written file's path, size, mode, ETag and content MD5
   * @throws {DomainError} FILE_CHANGED, FILE_TOO_LARGE, INVALID_ARGUMENT, INVALID_ENCODING, IS_DIRECTORY, or a write failure
   */
  async writeFile(
    input: {
      path: string;
      content: string;
      encoding: "utf8" | "base64";
      mode: number;
      expectedEtag?: string | undefined;
      checkoutWaitSeconds?: number | undefined;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const path = writablePath(input.path);
    const bytes = decodeContent(input.content, input.encoding);
    if (bytes.byteLength > this.limits.fileBytes)
      throw new DomainError(
        "FILE_TOO_LARGE",
        `The decoded content is ${bytes.byteLength} bytes; writes are limited to ${this.limits.fileBytes} bytes.`,
      );
    const expected = input.expectedEtag === undefined ? undefined : guardValue(input.expectedEtag);
    const wait = { requested: input.path, seconds: input.checkoutWaitSeconds ?? 0 };
    return this.withConflictWait("write_file", path, wait, signal, async (budget) => {
      // An unguarded write reads nothing, so it has no prior content or ETag to settle against.
      const prior = expected === undefined ? undefined : await this.guardedRead(path, expected, budget);
      const { etag } = await putOrConflict(
        this.objects.put(path.key, bytes, input.mode, budget, {
          tool: "write_file",
          guarded: prior !== undefined,
          ...(prior === undefined ? {} : priorContext(prior)),
        }),
      );
      return {
        resultKind: "file",
        path: path.absolute,
        sizeBytes: bytes.byteLength,
        mode: input.mode,
        etag,
        contentMd5: md5Hex(bytes),
      };
    });
  }

  /**
   * Read a UTF-8 file, apply exact-text edits in memory and write it back in one PUT.
   *
   * @param input - Validated edit_file arguments
   * @param input.path - File to edit
   * @param input.edits - Replacements applied in order, all or nothing
   * @param input.expectedEtag - Content MD5 the file must still have; omitted edits unguarded
   * @param input.mode - Permission bits for the rewritten file
   * @param input.checkoutWaitSeconds - How long to retry while a checkout holds the path; 0 or omitted fails at once
   * @param signal - The request's cancellation, which stops a conflict wait
   * @returns The written file's path, size, mode, ETag and content MD5, the replacement count and the changed line ranges
   * @throws {DomainError} FILE_CHANGED, EDIT_NO_MATCH, EDIT_AMBIGUOUS, INVALID_ARGUMENT, INVALID_ENCODING, FILE_TOO_LARGE, NOT_FOUND, IS_DIRECTORY, or a write failure
   */
  async editFile(
    input: {
      path: string;
      edits: readonly TextEdit[];
      expectedEtag?: string | undefined;
      mode?: number | undefined;
      checkoutWaitSeconds?: number | undefined;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const path = writablePath(input.path);
    const expected = input.expectedEtag === undefined ? undefined : guardValue(input.expectedEtag);
    const wait = { requested: input.path, seconds: input.checkoutWaitSeconds ?? 0 };
    return this.withConflictWait("edit_file", path, wait, signal, (budget) =>
      this.editOnce(path, input.edits, expected, input.mode, budget),
    );
  }

  /**
   * One attempt of an edit: read the file, apply the edits and PUT the result.
   *
   * @param path - File to edit
   * @param edits - Replacements applied in order, all or nothing
   * @param expected - Normalised content MD5 the file must still have, or undefined for an unguarded edit
   * @param requestedMode - Permission bits the caller asked for, if any
   * @param budget - This attempt's operation budget
   * @returns The edit_file result
   * @throws {PutConflict} When the PUT met a checkout, so the caller may retry from the read
   * @throws {DomainError} Any other failure of the attempt
   */
  private async editOnce(
    path: WorkspacePath,
    edits: readonly TextEdit[],
    expected: string | undefined,
    requestedMode: number | undefined,
    budget: OperationBudget,
  ): Promise<Record<string, unknown>> {
    let prior: PriorRead;
    if (expected !== undefined) prior = await this.guardedRead(path, expected, budget);
    else {
      const read = await this.objects.getBounded(path.key, this.limits.fileBytes, budget);
      if (read.kind === "notFound") throw await this.missingFile(path, budget);
      if (read.kind === "tooLarge") throw tooLarge(path, this.limits.fileBytes, read.sizeBytes);
      prior = { bytes: read.bytes, etag: read.metadata.etag };
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(prior.bytes);
    } catch {
      throw new DomainError("INVALID_ENCODING", `${path.absolute} is not valid UTF-8 text. Nothing was written.`, {
        recovery: "edit_file changes text files only; replace a binary file whole with write_file and encoding base64.",
      });
    }
    const outcome = applyEdits(text, edits, path.absolute);
    const bytes = Buffer.from(outcome.text, "utf8");
    if (bytes.byteLength > this.limits.fileBytes)
      throw new DomainError(
        "FILE_TOO_LARGE",
        `The edited file would be ${bytes.byteLength} bytes; files are limited to ${this.limits.fileBytes} bytes. Nothing was written.`,
      );
    // The current mode cannot be read back, so a script is recognised by its first line and kept executable.
    const mode = requestedMode ?? (outcome.text.startsWith("#!") ? SCRIPT_MODE : DEFAULT_MODE);
    const { etag } = await putOrConflict(
      this.objects.put(path.key, bytes, mode, budget, {
        ...priorContext(prior),
        tool: "edit_file",
        guarded: expected !== undefined,
      }),
    );
    return {
      resultKind: "file",
      path: path.absolute,
      sizeBytes: bytes.byteLength,
      mode,
      etag,
      contentMd5: md5Hex(bytes),
      replacements: outcome.replacements,
      changedLines: outcome.changedLines,
    };
  }

  /**
   * Run a whole write attempt (read, guard, edits, PUT) and, while a checkout
   * holds the path, run it again from the read. Each retry reads afresh, so
   * the guard and the edits are checked against what the holder left. Only a
   * `DELEGATION_CONFLICT` from the PUT is retried: nothing landed then. Waits
   * start at 1 s and double up to 4 s. A retry starts only within `waitSeconds`
   * of the start and with at least 10 s left before the overall deadline,
   * `start + max(budget, min(wait + 10 s, 50 s))`, and each attempt's budget
   * ends by that deadline. So a wait of up to 40 s is retried in full, a
   * longer one stops at 40 s, and a 50 s wait cannot pass 50 s. A 1 s wait
   * never retries. With a wait of 0 this is one attempt with the usual budget.
   *
   * @param tool - The tool writing, for the diagnostic event
   * @param path - File being written
   * @param wait - The path as the caller passed it, and how long the caller lets conflicts be retried
   * @param wait.requested - The path argument, named in the final conflict
   * @param wait.seconds - checkoutWaitSeconds; 0 fails at the first conflict
   * @param signal - The request's cancellation; it stops a wait and returns the last conflict
   * @param attempt - One whole attempt with its operation budget
   * @returns The attempt's result
   * @throws {DomainError} The last DELEGATION_CONFLICT naming the holders, with `waitedSeconds` and `attempts` once a wait ran, or any other failure at once
   */
  private async withConflictWait(
    tool: "write_file" | "edit_file",
    path: WorkspacePath,
    wait: { requested: string; seconds: number },
    signal: AbortSignal | undefined,
    attempt: (budget: OperationBudget) => Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    const waitSeconds = wait.seconds;
    const waitMs = waitSeconds * 1000;
    const budgetMs = this.objects.operationBudgetMs;
    const start = this.now();
    // Room for the wait plus one last attempt's reserve, within the 50 s total; never shorter than one operation.
    const deadline = start + Math.max(budgetMs, Math.min(waitMs + CONFLICT_RETRY_RESERVE_MS, CONFLICT_WAIT_LIMIT_MS));
    let attempts = 0;
    let pauseMs = CONFLICT_FIRST_PAUSE_MS;
    let conflicted = false;
    const report = (outcome: "written" | "conflict" | "changed" | "cancelled" | "error"): void => {
      if (!conflicted) return;
      this.logger?.event("file.conflict_wait", {
        tool,
        path: path.absolute,
        waitSeconds,
        attempts,
        waitedMs: this.now() - start,
        outcome,
      });
    };
    for (;;) {
      attempts++;
      let conflict: DomainError;
      try {
        const result = await attempt(this.objects.budget(Math.min(budgetMs, Math.max(1, deadline - this.now()))));
        report("written");
        return result;
      } catch (error) {
        if (!(error instanceof PutConflict)) {
          report(error instanceof DomainError && error.code === "FILE_CHANGED" ? "changed" : "error");
          throw error;
        }
        conflict = error.conflict;
      }
      if (waitMs === 0) throw await this.namedConflict(tool, path, wait.requested, conflict, {});
      conflicted = true;
      const resumeAt = this.now() + pauseMs;
      const waited = (): Promise<DomainError> =>
        this.namedConflict(tool, path, wait.requested, conflict, {
          waitedSeconds: (this.now() - start) / 1000,
          attempts,
        });
      if (resumeAt >= start + waitMs || deadline - resumeAt < CONFLICT_RETRY_RESERVE_MS) {
        report("conflict");
        throw await waited();
      }
      try {
        await this.sleep(pauseMs, signal);
      } catch {
        report("cancelled");
        throw await waited();
      }
      pauseMs = Math.min(pauseMs * 2, CONFLICT_MAX_PAUSE_MS);
    }
  }

  /**
   * The final write conflict in agent terms: the path as the caller passed
   * it, who holds the checkout (named executions, marked when started
   * through this server, or "another client"), and a recovery naming only
   * what works, offering terminate_process only for an own running holder.
   * The service's text stays in `context.detail`. The holder lookup is best
   * effort and bounded; when it fails the message says "another client" and
   * the recovery is the same.
   *
   * @param tool - The tool writing, for the diagnostic event
   * @param path - File being written
   * @param requested - The path argument as the caller passed it
   * @param conflict - The PUT's DELEGATION_CONFLICT
   * @param waited - `waitedSeconds` and `attempts` once a wait ran; empty otherwise
   * @param waited.waitedSeconds - Seconds spent waiting behind the checkout
   * @param waited.attempts - Attempts made, the first included
   * @returns DELEGATION_CONFLICT with the holders named
   */
  private async namedConflict(
    tool: "write_file" | "edit_file",
    path: WorkspacePath,
    requested: string,
    conflict: DomainError,
    waited: { waitedSeconds?: number; attempts?: number },
  ): Promise<DomainError> {
    const report = (await this.lookUpHolders(tool, path)) ?? { holders: [], otherClients: 0 };
    const shown = requested.length > CONFLICT_PATH_CHARS ? `${requested.slice(0, CONFLICT_PATH_CHARS)}…` : requested;
    const wait = waited.attempts === undefined ? "checkoutWaitSeconds" : "a longer checkoutWaitSeconds";
    let message = "";
    let terminate = "";
    for (let limit = CONFLICT_HOLDERS_SHOWN; limit >= 0; limit--) {
      const rendered = renderHolders(report, limit);
      message = `${JSON.stringify(shown)} is checked out by ${rendered.text}. Nothing was written.`;
      terminate = rendered.terminate;
      if (Buffer.byteLength(message, "utf8") <= ERROR_DETAIL_BYTES) break;
    }
    return new DomainError(conflict.code, message, {
      recovery: `Wait and retry, pass ${wait} to wait behind the holder (write_file and edit_file take it), or write a path outside the checkout.${terminate}`,
      context: { ...conflict.context, ...waited },
    });
  }

  /**
   * Ask who holds a checkout over `path`, within {@link HOLDER_LOOKUP_MS}.
   *
   * @param tool - The tool that met the checkout, for the diagnostic event
   * @param path - Path it was refused
   * @returns The report, or undefined when there is no lookup, it failed or it was too slow
   */
  private async lookUpHolders(
    tool: "write_file" | "edit_file" | "delete_files",
    path: WorkspacePath,
  ): Promise<HolderReport | undefined> {
    const describe = this.describeHolders;
    if (describe === undefined) return undefined;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${HOLDER_LOOKUP_MS} ms`)), HOLDER_LOOKUP_MS);
    });
    try {
      return await Promise.race([describe(path.absolute), late]);
    } catch (error) {
      this.logger?.event("file.holders_unavailable", { tool, path: path.absolute, reason: errorMessage(error) });
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Read the whole current file for a guarded write and check that its
   * content MD5 equals the caller's. The bytes become the write's prior
   * state, which proves a resend safe. Nothing is sent when the check fails.
   *
   * @param path - File the write targets
   * @param expected - Content MD5 the caller last read, normalised by {@link guardValue}
   * @param budget - The call's operation budget
   * @returns The file's current bytes and the ETag the read returned
   * @throws {DomainError} FILE_CHANGED when the file is gone or its content differs, naming a stale ETag passed in place of the Content MD5; FILE_TOO_LARGE when it is over the write limit; IS_DIRECTORY or a path error
   */
  private async guardedRead(path: WorkspacePath, expected: string, budget: OperationBudget): Promise<PriorRead> {
    const read = await this.objects.getBounded(path.key, this.limits.fileBytes, budget);
    if (read.kind === "notFound") {
      const missing = await this.missingFile(path, budget);
      if (missing.code !== "NOT_FOUND") throw missing;
      throw new DomainError(
        "FILE_CHANGED",
        `${path.absolute} no longer exists, so it changed since it was read. Nothing was written.`,
        {
          recovery:
            "Check the path with list_files or glob: the content you read is gone, so decide from what is there now whether the file should exist.",
        },
      );
    }
    if (read.kind === "tooLarge")
      throw new DomainError(
        "FILE_TOO_LARGE",
        `${path.absolute} exceeds the ${this.limits.fileBytes}-byte limit${read.sizeBytes === null ? "" : ` (${read.sizeBytes} bytes)`}, so expectedEtag cannot be checked against its content. Nothing was written.`,
        { recovery: "Change the file with a shell command in exec_command." },
      );
    const actual = md5Hex(read.bytes);
    if (actual === expected) return { bytes: read.bytes, etag: read.metadata.etag };
    // A value equal to the stored ETag but not to the content means the ETag is stale: the content changed
    // since the last object-API write, so FILE_CHANGED is true either way, but the caller may have passed the
    // ETag by mistake, and the refusal names that rather than send it re-reading the same stale value.
    if (read.metadata.etag?.toLowerCase() === expected)
      throw new DomainError(
        "FILE_CHANGED",
        `${path.absolute} changed since its last write through the object API: expectedEtag equals its ETag, which is stale, not its Content MD5, which is now ${actual}. Nothing was written.`,
        {
          recovery:
            "If you passed the ETag, pass the Content MD5 instead: read the file with read_file, check the change still fits its content, and retry with the Content MD5 it reports as expectedEtag.",
          context: { contentMd5: actual, sizeBytes: read.bytes.byteLength },
        },
      );
    throw new DomainError(
      "FILE_CHANGED",
      `${path.absolute} changed since it was read: its Content MD5 is now ${actual}, not ${expected}. Nothing was written.`,
      {
        recovery:
          "If contentMd5 equals the sentMd5 of an earlier WRITE_NOT_APPLIED or OUTCOME_UNKNOWN for this file, that write landed late and the file already holds it: do not redo the change. Otherwise read the file again, redo the change against its current content, and retry with the Content MD5 it reports as expectedEtag.",
        context: { contentMd5: actual, sizeBytes: read.bytes.byteLength },
      },
    );
  }

  /**
   * Delete files, links and, with `recursive`, whole directories. Every path
   * is checked before anything is deleted, so a refused path leaves all of
   * them in place. A path that does not exist is reported, not refused, so a
   * stopped call can be repeated unchanged.
   *
   * @param input - Validated arguments
   * @param input.paths - Paths to delete; one inside another listed path is covered by it
   * @param input.recursive - Whether directories may be deleted
   * @param input.dryRun - Count what would go, and delete nothing
   * @param signal - The request's cancellation, which stops further batches
   * @returns What is gone and what is left, confirmed by listing
   * @throws {DomainError} INVALID_ARGUMENT for the disk root, RESERVED_PATH, IS_DIRECTORY without `recursive`, SYMLINK_NOT_FOLLOWED or NOT_DIRECTORY for a path through a link or file; DELEGATION_CONFLICT or another refusal when nothing at all was deleted
   */
  async deleteFiles(
    input: { paths: readonly string[]; recursive: boolean; dryRun: boolean },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const budget = this.objects.budget();
    const requested = new Map(input.paths.map((raw) => [deletablePath(raw).absolute, raw]));
    const roots = [...requested].filter(
      ([absolute]) => ![...requested.keys()].some((other) => absolute.startsWith(`${other}/`)),
    );
    const targets: DeletionTarget[] = [];
    for (let start = 0; start < roots.length; start += DELETE_CHECKS)
      targets.push(
        ...(await Promise.all(
          roots.slice(start, start + DELETE_CHECKS).map(([, raw]) => this.deletionTarget(raw, budget)),
        )),
      );
    const directory = input.recursive ? undefined : targets.find((target) => target.kind === "directory");
    if (directory !== undefined)
      throw new DomainError("IS_DIRECTORY", `${directory.path.absolute} is a directory. Nothing was deleted.`, {
        recovery: "Pass recursive: true to delete directories with everything in them; dryRun: true counts it first.",
      });
    const deletion = new Deletion(this.objects, budget, signal);
    const outcome = await (input.dryRun ? deletion.preview(targets) : deletion.run(targets));
    return this.deletionResult(outcome, input.dryRun);
  }

  /**
   * What is at a path to delete.
   *
   * @param raw - Path as the caller wrote it
   * @param budget - Operation budget for the checks
   * @returns The path and its kind, null when nothing is there
   * @throws {DomainError} When the path leads through a link or a file, or a check fails
   */
  private async deletionTarget(raw: string, budget: OperationBudget): Promise<DeletionTarget> {
    const path = resolveWorkspacePath(raw);
    try {
      const { kind } = await this.statFile({ path: raw }, budget);
      return { path, kind: kind === "directory" || kind === "special" ? kind : "file" };
    } catch (error) {
      if (error instanceof DomainError && error.code === "NOT_FOUND") return { path, kind: null };
      throw error;
    }
  }

  /**
   * The result of a deletion, with sample lists cut to fit the result limit:
   * a result too large to send would hide that files were deleted.
   *
   * @param outcome - What the deletion did
   * @param dryRun - Whether it only counted
   * @returns The structured result
   * @throws {DomainError} The common failure when every delete was refused and nothing is gone
   */
  private async deletionResult(outcome: DeletionOutcome, dryRun: boolean): Promise<Record<string, unknown>> {
    const groups = new Map<string, { error: DomainError; keys: string[] }>();
    for (const [key, error] of outcome.failures) {
      const group = groups.get(error.code);
      if (group === undefined) groups.set(error.code, { error, keys: [key] });
      else group.keys.push(key);
    }
    const failures: { code: string; message: string; count: number; keys: string[] }[] = [];
    for (const [code, { error, keys }] of groups) {
      let message = error.message;
      let terminate = "";
      if (code === "DELEGATION_CONFLICT") {
        const report = await this.lookUpHolders("delete_files", resolveWorkspacePath(keys[0] ?? ""));
        const rendered = renderHolders(report ?? { holders: [], otherClients: 0 }, CONFLICT_HOLDERS_SHOWN);
        message = `checked out by ${rendered.text}.`;
        terminate = rendered.terminate;
      }
      if (groups.size === 1 && outcome.files + outcome.directories === 0 && outcome.stoppedBy === null) {
        if (code !== "DELEGATION_CONFLICT") throw error;
        throw new DomainError(
          "DELEGATION_CONFLICT",
          `${shortPath(absoluteFromKey(keys[0] ?? ""))} is ${message} Nothing was deleted.`,
          {
            recovery: `Wait for the holder to finish, then make the same call again.${terminate}`,
            context: error.context,
          },
        );
      }
      failures.push({ code, message: `${message}${terminate}`, count: keys.length, keys });
    }
    const complete = outcome.targets.every(({ state }) => ["deleted", "absent", "found"].includes(state));
    const build = (shown: number): Record<string, unknown> => ({
      resultKind: "deletion",
      dryRun,
      complete: complete && outcome.stoppedBy === null,
      stoppedBy: outcome.stoppedBy,
      ...(outcome.stopError === null ? {} : { stopError: outcome.stopError.message }),
      files: outcome.files,
      directories: outcome.directories,
      targetCount: outcome.targets.length,
      // Unfinished paths first, so a cut list keeps them.
      targets: [...outcome.targets]
        .sort((a, b) => Number(a.state === "deleted") - Number(b.state === "deleted"))
        .slice(0, shown)
        .map((target) => ({ ...target, path: shortPath(target.path) })),
      failures: failures.map(({ keys, ...failure }) => ({ ...failure, paths: samplePaths(keys, shown) })),
      remaining: {
        count: outcome.remaining.length,
        paths: samplePaths(outcome.remaining, shown),
        /** Accepted by Archil yet still listed: something the object API cannot see, or a command still writing. */
        unexplained: outcome.stoppedBy === null && outcome.remaining.some((key) => !outcome.failures.has(key)),
      },
    });
    for (let shown = DELETE_PATHS_SHOWN; shown > 0; shown = Math.floor(shown / 2)) {
      const result = build(shown);
      if (renderedBytes(result) <= this.limits.resultBytes) return result;
    }
    return build(0);
  }

  async statFile(input: { path: string }, budget = this.objects.budget()): Promise<Record<string, unknown>> {
    const path = resolveWorkspacePath(input.path);
    if (path.key === "") return directoryStat(path.absolute, null);
    const [head, listing] = await Promise.allSettled([
      this.objects.head(path.key, budget),
      this.directoryListing(path, budget),
    ]);
    if (head.status === "rejected") {
      if (!isUnsupported(head.reason)) throw head.reason;
      // The object API refuses to read symbolic links and special files, and cannot say which this is.
      if (input.path.endsWith("/")) throw symlinkRoot(path);
      return {
        resultKind: "file",
        path: path.absolute,
        kind: "special",
        sizeBytes: null,
        etag: null,
        lastModified: await this.listedModified(path, budget),
      };
    }
    if (listing.status === "rejected") throw listing.reason;
    const metadata = head.value;
    const directory = listing.value;
    if (metadata !== null && input.path.endsWith("/")) throw notDirectory(path, true);
    if (metadata !== null)
      return {
        resultKind: "file",
        path: path.absolute,
        kind: "file",
        sizeBytes: metadata.sizeBytes,
        etag: metadata.etag,
        lastModified: metadata.lastModified,
        contentType: metadata.contentType,
      };
    if (directory !== null) return directoryStat(path.absolute, directory.lastModified);
    throw await this.missingPath(path, budget);
  }

  async listFiles(input: {
    path: string;
    recursive: boolean;
    limit: number;
    exclude: readonly string[];
    continuationToken?: string | undefined;
  }): Promise<Record<string, unknown>> {
    const path = resolveWorkspacePath(input.path);
    return input.recursive ? this.listRecursive(path, input) : this.listImmediate(path, input);
  }

  async glob(input: {
    pattern: string;
    directory: string;
    limit: number;
    exclude: readonly string[];
    continuationToken?: string | undefined;
  }): Promise<Record<string, unknown>> {
    let pattern = input.pattern;
    let directory: WorkspacePath;
    if (pattern.startsWith("/")) {
      const searchRoot = resolveWorkspacePath(input.directory);
      if (searchRoot.key !== "")
        throw new DomainError(
          "INVALID_ARGUMENT",
          "An absolute pattern requires the default search directory; combine it with directory '.' or omit directory.",
        );
      if (pattern !== "/mnt/archil" && !pattern.startsWith("/mnt/archil/"))
        throw new DomainError(
          "UNSUPPORTED_PATH",
          "Native file tools support only /mnt/archil and its descendants. The requested path is outside that workspace.",
          {
            recovery:
              "Use a shared-workspace path, or run an ordinary shell command to inspect an execution-local file.",
          },
        );
      pattern = pattern.slice("/mnt/archil".length).replace(/^\/+/u, "");
      directory = searchRoot;
    } else {
      directory = resolveWorkspacePath(input.directory);
    }
    const globLimits = { patternBytes: this.limits.globPatternBytes, alternatives: this.limits.globAlternatives };
    const compiled = compileGlob(pattern, globLimits);
    const excludes = this.excludeMatcher(input.exclude);
    const base = directory.key === "" ? "" : `${directory.key}/`;
    const query = JSON.stringify([directory.key, compiled.pattern, input.limit, input.exclude]);
    const resumed =
      input.continuationToken === undefined ? undefined : this.resume("glob", "glob", query, input.continuationToken);
    const budget = this.objects.budget();
    const scan = new TreeScan(
      this.objects,
      // Directories the pattern names literally are searched even when excluded.
      { base, exemptDepth: compiled.literalPrefix.split("/").length - 1, excludes },
      resumed === undefined ? startScan(`${base}${compiled.literalPrefix}`) : structuredClone(resumed.scan),
    );
    // The search root must exist as a directory. Any key found beneath it proves that,
    // so it is only checked when a fresh scan finds none; a resumed query already passed.
    let rootProven = resumed !== undefined || directory.key === "";

    const paths: string[] = [];
    const special: string[] = [];
    let probes = 0;
    let scanned = 0;
    let scanLimitReached = false;
    let usedBytes = 0;
    const entryBudget = this.entryBudget({
      resultKind: "files",
      directory: directory.absolute,
      pattern: input.pattern,
      paths: [],
      scannedEntries: Number.MAX_SAFE_INTEGER,
      // "limit was not reached" is the longer rendered phrase, so size every page against it.
      scanLimitReached: false,
    });
    while (paths.length < input.limit) {
      const object = scan.peek();
      if (object === null) break;
      if (scanned >= this.limits.globScanEntries) {
        scanLimitReached = true;
        break;
      }
      if (object === undefined) {
        if (scanned > 0 && budget.remainingMs() < PAGE_RESERVE_MS) break;
        const received = await scan.fetch(budget, Math.min(1000, this.limits.globScanEntries - scanned));
        if (!rootProven) {
          if (received === 0) await this.requireDirectory(directory, budget);
          rootProven = true;
        }
        continue;
      }
      if (!object.key.endsWith("/") && compiled.matches(object.key.slice(base.length))) {
        const matched = absoluteFromKey(object.key);
        let isSpecial = false;
        if (object.sizeBytes === 0) {
          if (probes >= SPECIAL_PROBES_PER_PAGE) break;
          if (scanned > 0 && budget.remainingMs() < PAGE_RESERVE_MS) break;
          probes++;
          isSpecial = await this.isSpecial(matched, budget);
        }
        const cost = pageItemBytes(isSpecial ? `${matched}${GLOB_SPECIAL_SUFFIX}` : matched);
        // Keep the first omitted match unscanned for the next page.
        if (usedBytes + cost > entryBudget) {
          if (paths.length === 0) throw this.entryTooLarge();
          break;
        }
        paths.push(matched);
        if (isSpecial) special.push(matched);
        usedBytes += cost;
      }
      scan.take();
      scanned++;
    }
    const more = scan.peek() !== null;
    return this.fitResult({
      resultKind: "files",
      directory: directory.absolute,
      pattern: input.pattern,
      paths,
      ...(special.length > 0 ? { special } : {}),
      scannedEntries: scanned,
      scanLimitReached,
      ...excludedReport(scan.excluded),
      ...(more
        ? { continuationToken: this.continuations.issue("glob", query, { kind: "glob", scan: scan.state }) }
        : {}),
    });
  }

  /**
   * Search file contents under a directory.
   *
   * @param input - Validated grep arguments
   * @param input.pattern - Literal text, or a regular expression with `regex`
   * @param input.regex - Treat the pattern as a regular expression
   * @param input.ignoreCase - Match regardless of case
   * @param input.directory - Directory to search
   * @param input.include - Glob a file's path relative to the directory must match
   * @param input.exclude - Directory names to skip
   * @param input.limit - Most matches to return
   * @param input.continuationToken - Token from the previous page
   * @returns A `matches` page
   */
  async grep(input: {
    pattern: string;
    regex: boolean;
    ignoreCase: boolean;
    directory: string;
    include?: string | undefined;
    exclude: readonly string[];
    limit: number;
    continuationToken?: string | undefined;
  }): Promise<Record<string, unknown>> {
    const directory = resolveWorkspacePath(input.directory);
    const query = JSON.stringify([
      directory.key,
      input.pattern,
      input.regex,
      input.ignoreCase,
      input.include ?? null,
      input.limit,
      input.exclude,
    ]);
    const resumed =
      input.continuationToken === undefined ? undefined : this.resume("grep", "grep", query, input.continuationToken);
    const grep = new Grep(this.objects, this.limits, {
      verifyRoot: async (path, budget) => {
        try {
          await this.requireDirectory(path, budget);
        } catch (error) {
          throw error instanceof DomainError && error.code === "NOT_DIRECTORY" ? grepFileRoot(path, error) : error;
        }
      },
      excludes: (names) => this.excludeMatcher(names),
      excludedReport,
    });
    const { result, state } = await grep.search(
      { ...input, directory, exclude: input.exclude },
      resumed === undefined ? undefined : structuredClone(resumed),
      this.objects.budget(),
    );
    return this.fitResult({
      ...result,
      ...(state === null ? {} : { continuationToken: this.continuations.issue("grep", query, state) }),
    });
  }
  /**
   * Read the last lines of a text file, or the lines before `beforeByte`.
   *
   * @param path - File to read
   * @param options - Page settings
   * @param options.limit - Most lines to return
   * @param options.lineNumbers - Prefix lines with their numbers when they are counted
   * @param options.beforeByte - End the page before this byte; the file's end when undefined
   * @param options.budget - The call's operation budget
   * @returns A tail page
   */
  private async readTail(
    path: WorkspacePath,
    options: { limit: number; lineNumbers: boolean; beforeByte: number | undefined; budget: OperationBudget },
  ): Promise<Record<string, unknown>> {
    const { budget, beforeByte } = options;
    const budgetBytes = tailContentBudget(this.limits.resultBytes, path.absolute);
    // One byte more than a page can hold decides every line boundary the page could start at.
    const windowBytes = budgetBytes + 1;
    const first =
      beforeByte === undefined
        ? await this.objects.readTail(path.key, windowBytes, budget)
        : await this.objects.readSlice(
            path.key,
            Math.max(0, beforeByte - windowBytes),
            Math.max(1, beforeByte),
            budget,
          );
    if (first.kind === "notFound") throw await this.missingFile(path, budget);
    let size = first.totalBytes;
    let metadata = first.metadata;
    if (beforeByte !== undefined && beforeByte > size)
      throw shrankDuringTail(path, `is now ${size} bytes, before byte ${beforeByte}`);
    let window: TailWindow = {
      bytes: first.bytes.subarray(0, Math.max(0, (beforeByte ?? size) - first.start)),
      start: first.start,
      firstLine: null,
    };
    const pageOptions = { limit: options.limit, lineNumbers: options.lineNumbers, budgetBytes, subject: path.absolute };
    let totalLines: number | null = null;
    let contentMd5: string | null = null;
    if (size <= this.limits.fileBytes) {
      // A file within the read limit is read whole in one request, so its lines are numbered and counted
      // from a single version of it; stitching ranges could join bytes of two versions.
      const whole = await this.objects.getBounded(path.key, this.limits.fileBytes, budget);
      if (whole.kind === "notFound") throw shrankDuringTail(path, "was removed");
      if (whole.kind === "ok") {
        size = whole.bytes.byteLength;
        metadata = whole.metadata;
        if (beforeByte !== undefined && beforeByte > size)
          throw shrankDuringTail(path, `is now ${size} bytes, before byte ${beforeByte}`);
        window = { bytes: whole.bytes.subarray(0, beforeByte ?? size), start: 0, firstLine: 1 };
        totalLines = countLines(whole.bytes);
        contentMd5 = md5Hex(whole.bytes);
      }
      // A file that grew past the limit meanwhile keeps the first read, uncounted.
    }
    const counted = totalLines !== null;
    // A mid-file window holds every byte of the budget-plus-one range asked for (the object client refuses a
    // short 206, and beforeByte never exceeds the size read), so no line that starts before it can fit.
    const page = tailPage(window, pageOptions);
    const startLine = counted ? page.startLine : null;
    const previous =
      page.startByte === 0
        ? undefined
        : page.cutLine || startLine === null
          ? { beforeByte: page.startByte }
          : { offset: Math.max(1, startLine - options.limit), limit: Math.min(options.limit, startLine - 1) };
    return this.assertFits({
      resultKind: "file",
      path: path.absolute,
      encoding: "utf8",
      from: "end",
      content: page.content,
      sizeBytes: size,
      etag: metadata.etag,
      lastModified: metadata.lastModified,
      ...(contentMd5 === null ? {} : { contentMd5 }),
      startByte: page.startByte,
      endByte: page.endByte,
      startLine,
      endLine: startLine === null ? null : startLine + page.lines - 1,
      totalLines,
      ...(page.cutLine ? { cutLine: true } : {}),
      ...(previous === undefined ? {} : { previous }),
    });
  }

  private async readBase64(
    path: WorkspacePath,
    continuationToken: string | undefined,
    budget: OperationBudget,
  ): Promise<Record<string, unknown>> {
    const query = JSON.stringify(["base64", path.key]);
    const state =
      continuationToken === undefined ? undefined : this.resume("base64", "read_file", query, continuationToken);
    const offset = state?.offset ?? 0;
    const chunkBytes = base64ChunkBytes(this.limits.resultBytes, path.absolute);
    const read = await this.objects.readRange(path.key, offset, chunkBytes, budget, state?.etag ?? null);
    if (read.kind === "notFound") throw await this.missingFile(path, budget);
    if (read.kind === "changed") throw changedDuringRead(path);
    const totalBytes = read.totalBytes;
    if (totalBytes !== null && totalBytes > this.limits.fileBytes)
      throw tooLarge(path, this.limits.fileBytes, totalBytes);
    if (
      state !== undefined &&
      ((state.etag !== null && read.metadata.etag !== state.etag) ||
        (state.totalBytes !== null && totalBytes !== null && state.totalBytes !== totalBytes))
    )
      throw changedDuringRead(path);
    const nextOffset = offset + read.bytes.byteLength;
    const more = totalBytes !== null ? nextOffset < totalBytes : read.bytes.byteLength === chunkBytes;
    // Chunks are served statelessly, so only a file read whole in one chunk has a guard value.
    const whole = offset === 0 && !more && totalBytes === read.bytes.byteLength;
    const result = {
      resultKind: "file",
      path: path.absolute,
      encoding: "base64",
      content: Buffer.from(read.bytes).toString("base64"),
      sizeBytes: totalBytes ?? nextOffset,
      etag: read.metadata.etag,
      lastModified: read.metadata.lastModified,
      ...(whole ? { contentMd5: md5Hex(read.bytes) } : {}),
      offsetBytes: offset,
      truncated: more,
      ...(more
        ? {
            continuationToken: this.continuations.issue("read_file", query, {
              kind: "base64",
              offset: nextOffset,
              etag: read.metadata.etag,
              totalBytes,
            } satisfies Base64State),
          }
        : {}),
    };
    return this.assertFits(result);
  }

  /**
   * Fail closed when a completed result exceeds the configured plain-text
   * result budget; every paging path sizes pages to prevent it.
   *
   * @param result - Result about to be returned
   * @returns The same result when it fits
   * @throws {DomainError} RESOURCE_UNAVAILABLE when it does not fit
   */
  private assertFits(result: Record<string, unknown>): Record<string, unknown> {
    if (renderedBytes(result) <= this.limits.resultBytes) return result;
    throw new DomainError(
      "RESOURCE_UNAVAILABLE",
      `The result exceeds the ${this.limits.resultBytes}-byte result limit.`,
      { recovery: "Raise resultBytes, or request less data." },
    );
  }

  private async listImmediate(
    path: WorkspacePath,
    input: { limit: number; exclude: readonly string[]; continuationToken?: string | undefined },
  ): Promise<Record<string, unknown>> {
    const prefix = path.key === "" ? "" : `${path.key}/`;
    const query = JSON.stringify([path.key, false, input.limit]);
    const resumed =
      input.continuationToken === undefined
        ? undefined
        : this.resume("list", "list_files", query, input.continuationToken);
    const budget = this.objects.budget();
    const entries: FileEntry[] = [];
    const buffered = [...(resumed?.buffered ?? [])];
    let providerToken = resumed?.providerToken ?? null;
    let exhausted = resumed?.exhausted ?? false;
    // A resumed query already proved the directory exists.
    let sawAny = resumed !== undefined;
    let usedBytes = 0;
    const entryBudget = this.entryBudget({
      resultKind: "files",
      path: path.absolute,
      recursive: false,
      entries: [],
    });
    let probes = 0;
    const confirmed = new Set<FileEntry>();
    while (entries.length < input.limit) {
      const next = buffered[0];
      if (next !== undefined) {
        if (next.kind === "file" && next.sizeBytes === 0 && !confirmed.has(next)) {
          if (probes >= SPECIAL_PROBES_PER_PAGE) break;
          if (entries.length > 0 && budget.remainingMs() < PAGE_RESERVE_MS) break;
          probes++;
          if (await this.isSpecial(next.path, budget)) buffered[0] = specialEntry(next);
          else confirmed.add(next);
          continue;
        }
        const cost = pageItemBytes(next);
        // Keep the first omitted entry for the next page.
        if (usedBytes + cost > entryBudget) {
          if (entries.length === 0) throw this.entryTooLarge();
          break;
        }
        buffered.shift();
        entries.push(next);
        usedBytes += cost;
        continue;
      }
      if (exhausted) break;
      if (entries.length > 0 && budget.remainingMs() < PAGE_RESERVE_MS) break;
      const page = await this.objects.list({ prefix, delimiter: true, continuationToken: providerToken, budget });
      providerToken = page.nextContinuationToken;
      exhausted = !page.isTruncated || page.nextContinuationToken === null;
      for (const object of page.objects) {
        sawAny = true;
        if (object.key === prefix) continue;
        buffered.push(
          object.key.endsWith("/")
            ? directoryEntry(absoluteFromKey(object.key), object.lastModified)
            : fileEntry(object),
        );
      }
      for (const common of page.commonPrefixes) {
        sawAny = true;
        buffered.push(directoryEntry(absoluteFromKey(common), null));
      }
    }
    if (!sawAny) await this.requireListable(path, budget);
    const more = buffered.length > 0 || !exhausted;
    return this.fitResult({
      resultKind: "files",
      path: path.absolute,
      recursive: false,
      entries,
      ...(more
        ? {
            continuationToken: this.continuations.issue("list_files", query, {
              kind: "list",
              providerToken,
              buffered,
              exhausted,
            }),
          }
        : {}),
    });
  }

  private async listRecursive(
    path: WorkspacePath,
    input: { limit: number; exclude: readonly string[]; continuationToken?: string | undefined },
  ): Promise<Record<string, unknown>> {
    const prefix = path.key === "" ? "" : `${path.key}/`;
    const excludes = this.excludeMatcher(input.exclude);
    const query = JSON.stringify([path.key, true, input.limit, input.exclude]);
    const resumed =
      input.continuationToken === undefined
        ? undefined
        : this.resume("tree", "list_files", query, input.continuationToken);
    const budget = this.objects.budget();
    const scan = new TreeScan(
      this.objects,
      { base: prefix, exemptDepth: 0, excludes },
      resumed === undefined ? startScan(prefix) : structuredClone(resumed.scan),
    );
    // A resumed query already proved the directory exists.
    let sawAny = resumed !== undefined;
    const entries: FileEntry[] = [];
    let usedBytes = 0;
    let probes = 0;
    const entryBudget = this.entryBudget({
      resultKind: "files",
      path: path.absolute,
      recursive: true,
      entries: [],
    });
    while (entries.length < input.limit) {
      const next = scan.peek();
      if (next === null) break;
      if (next === undefined) {
        if (entries.length > 0 && budget.remainingMs() < PAGE_RESERVE_MS) break;
        if ((await scan.fetch(budget)) > 0) sawAny = true;
        continue;
      }
      // Directory markers are implied by the file paths of a recursive listing.
      if (next.key.endsWith("/")) {
        scan.take();
        continue;
      }
      let entry = fileEntry(next);
      if (next.sizeBytes === 0) {
        if (probes >= SPECIAL_PROBES_PER_PAGE) break;
        if (entries.length > 0 && budget.remainingMs() < PAGE_RESERVE_MS) break;
        probes++;
        if (await this.isSpecial(entry.path, budget)) entry = specialEntry(entry);
      }
      const cost = pageItemBytes(entry);
      // Keep the first omitted entry for the next page.
      if (usedBytes + cost > entryBudget) {
        if (entries.length === 0) throw this.entryTooLarge();
        break;
      }
      scan.take();
      entries.push(entry);
      usedBytes += cost;
    }
    if (!sawAny) await this.requireListable(path, budget);
    const more = scan.peek() !== null;
    return this.fitResult({
      resultKind: "files",
      path: path.absolute,
      recursive: true,
      entries,
      ...excludedReport(scan.excluded),
      ...(more
        ? { continuationToken: this.continuations.issue("list_files", query, { kind: "tree", scan: scan.state }) }
        : {}),
    });
  }

  /**
   * Rendered bytes available to a page's entries after its envelope and a
   * conservative continuation token.
   *
   * @param skeleton - Result fields other than entries/paths and the continuation token
   * @returns Budget for entry line bytes plus line separators
   * @throws {DomainError} RESOURCE_UNAVAILABLE when the envelope cannot fit one entry
   */
  private entryBudget(skeleton: Record<string, unknown>): number {
    const sized = {
      ...skeleton,
      continuationToken: TOKEN_PLACEHOLDER,
      excluded: { count: Number.MAX_SAFE_INTEGER, directories: [] },
    };
    const base = renderedBytes(sized);
    // The empty skeleton renders either "(empty)" (list_files) or "Paths: none"
    // (glob). Adding entries replaces that marker with entry lines; each page
    // item cost includes its trailing newline, so derive the exact difference.
    const budget = Array.isArray(skeleton.paths)
      ? this.limits.resultBytes - base + textBytes(GLOB_EMPTY_PATHS) - textBytes(GLOB_PATHS_HEADER)
      : this.limits.resultBytes - base + textBytes(LIST_EMPTY_ENTRY) + 1;
    if (budget <= 0)
      throw new DomainError(
        "RESOURCE_UNAVAILABLE",
        `The result limit cannot fit a listing entry for ${this.limits.resultBytes} bytes.`,
        { recovery: "Raise resultBytes." },
      );
    return budget;
  }

  private entryTooLarge(): DomainError {
    return new DomainError(
      "RESOURCE_UNAVAILABLE",
      `One listing entry exceeds the ${this.limits.resultBytes}-byte result limit.`,
      { recovery: "Raise resultBytes." },
    );
  }

  /**
   * Keep a completed page within the result budget, shrinking only the
   * optional excluded-directory report if long paths push it over.
   *
   * @param result - Completed page result
   * @returns The result within the limit
   * @throws {DomainError} RESOURCE_UNAVAILABLE when the page cannot fit
   */
  private fitResult(result: Record<string, unknown>): Record<string, unknown> {
    const limit = this.limits.resultBytes;
    if (renderedBytes(result) <= limit) return result;
    const excluded = result.excluded as { count: number; directories: string[] } | undefined;
    if (excluded !== undefined) {
      const directories = [...excluded.directories];
      while (directories.length > 0) {
        directories.pop();
        const candidate = { ...result, excluded: { count: excluded.count, directories } };
        if (renderedBytes(candidate) <= limit) return candidate;
      }
    }
    return this.assertFits(result);
  }

  /**
   * Compile exclusion names into one matcher.
   *
   * @param names - Directory names, each optionally a single-segment glob
   * @returns Whether a directory name is excluded
   * @throws {DomainError} INVALID_ARGUMENT for a name with a slash or a `.`/`..` name; INVALID_PATTERN for unsupported glob syntax
   */
  private excludeMatcher(names: readonly string[]): (name: string) => boolean {
    const matchers = names.map((name) => {
      if (name.includes("/") || name === "." || name === "..")
        throw new DomainError(
          "INVALID_ARGUMENT",
          `exclude entry ${JSON.stringify(name)} is not a directory name; give single names such as node_modules, without slashes.`,
        );
      return compileGlob(name, {
        patternBytes: this.limits.globPatternBytes,
        alternatives: this.limits.globAlternatives,
      });
    });
    return (name) => matchers.some((matcher) => matcher.matches(name));
  }

  /**
   * After a listing found nothing at all beneath `path`: succeed for the root, otherwise report what is there instead.
   *
   * @param path - Directory that was listed
   * @param budget - Operation budget for the checks
   * @throws {DomainError} NOT_DIRECTORY when the path is a file, SYMLINK_NOT_FOLLOWED when it or a directory above it is a symbolic link, NOT_FOUND when nothing is there
   */
  private async requireListable(path: WorkspacePath, budget: OperationBudget): Promise<void> {
    if (path.key === "") return;
    let metadata: Awaited<ReturnType<ObjectClient["head"]>>;
    try {
      metadata = await this.objects.head(path.key, budget);
    } catch (error) {
      if (isUnsupported(error)) throw symlinkRoot(path);
      throw error;
    }
    if (metadata !== null) throw notDirectory(path);
    throw await this.missingPath(path, budget);
  }

  /**
   * Whether a 0-byte listed entry is a symbolic link or special file, which the object API refuses to read.
   *
   * @param absolute - The entry's absolute path
   * @param budget - Operation budget for the HEAD probe
   * @returns True when the HEAD is refused as an unsupported file type; false for a regular or vanished file
   */
  private async isSpecial(absolute: string, budget: OperationBudget): Promise<boolean> {
    try {
      await this.objects.head(resolveWorkspacePath(absolute).key, budget);
      return false;
    } catch (error) {
      if (isUnsupported(error)) return true;
      throw error;
    }
  }

  /**
   * The modification time a listing reports for exactly `path`'s key, for an
   * entry HEAD cannot read. The exact key sorts before any longer key that
   * shares it as a prefix, so one key is enough.
   *
   * @param path - Entry whose listed time is wanted
   * @param budget - Operation budget for the listing request
   * @returns The listed modification time, or null when the listing does not show the key
   */
  private async listedModified(path: WorkspacePath, budget: OperationBudget): Promise<string | null> {
    const page = await this.objects.list({ prefix: path.key, delimiter: false, maxKeys: 1, budget });
    const first = page.objects[0];
    return first !== undefined && first.key === path.key ? first.lastModified : null;
  }

  /**
   * The error for a file read that found no object: IS_DIRECTORY when a directory is there,
   * otherwise the missing-path diagnosis.
   *
   * @param path - Path that was read
   * @param budget - Operation budget shared by the directory and ancestor probes
   * @returns The error to throw
   */
  private async missingFile(path: WorkspacePath, budget: OperationBudget): Promise<DomainError> {
    // The read already showed there is no file here; only a directory remains possible.
    if ((await this.directoryListing(path, budget)) !== null) return isDirectory(path);
    return await this.missingPath(path, budget);
  }

  /**
   * The error for a path with neither a file nor a directory at its key. Walks the
   * ancestors deepest-first with HEAD: a symlink or special file there cannot be
   * followed by the object API, and a regular file blocks any path beneath it.
   *
   * @param path - Path whose key was confirmed absent
   * @param budget - Operation budget shared by the ancestor probes
   * @returns NOT_FOUND when every ancestor is absent or a directory
   * @throws {DomainError} SYMLINK_NOT_FOLLOWED for an ancestor the object API refuses to read, which can only be a link since the caller used it as a directory; NOT_DIRECTORY for a regular file ancestor
   */
  private async missingPath(path: WorkspacePath, budget: OperationBudget): Promise<DomainError> {
    for (let length = path.segments.length - 1; length >= 1; length--) {
      const segments = path.segments.slice(0, length);
      const key = segments.join("/");
      const ancestor: WorkspacePath = { absolute: absoluteFromKey(key), key, segments };
      let metadata: Awaited<ReturnType<ObjectClient["head"]>>;
      try {
        metadata = await this.objects.head(key, budget);
      } catch (error) {
        if (isUnsupported(error)) throw symlinkInPath(path, ancestor);
        throw error;
      }
      if (metadata !== null) throw fileBlocksPath(path, ancestor);
    }
    return notFound(path);
  }

  private resume<K extends ContinuationState["kind"]>(
    kind: K,
    tool: string,
    query: string,
    token: string,
  ): Extract<ContinuationState, { kind: K }> {
    const state = this.continuations.resolve(tool, query, token);
    if (!isKind(state, kind))
      throw new DomainError("CURSOR_INVALID", "The continuation token belongs to a different tool.", {
        recovery: "Repeat the query without a continuation token.",
      });
    return state;
  }

  /**
   * Throw NOT_FOUND or NOT_DIRECTORY unless the path is a directory with positive evidence.
   *
   * @param path - Validated workspace path expected to be a directory
   * @param budget - Operation budget shared by the object requests made here
   * @param trailingSlash - True when the caller wrote the path with a trailing slash, which the recovery text then names
   * @throws {DomainError} NOT_DIRECTORY when the path is a file, SYMLINK_NOT_FOLLOWED when it or a directory above it is a symbolic link, NOT_FOUND when nothing exists there
   */
  private async requireDirectory(path: WorkspacePath, budget: OperationBudget, trailingSlash = false): Promise<void> {
    const [listing, head] = await Promise.allSettled([
      this.directoryListing(path, budget),
      this.objects.head(path.key, budget),
    ]);
    if (listing.status === "rejected") throw listing.reason;
    if (listing.value !== null) return;
    if (head.status === "rejected") throw isUnsupported(head.reason) ? symlinkRoot(path) : head.reason;
    if (head.value !== null) throw notDirectory(path, trailingSlash);
    throw await this.missingPath(path, budget);
  }

  /**
   * Positive evidence that `path` is a directory, from one listing request: its
   * marker key or any key beneath it. Provider failures propagate rather than
   * read as absence.
   *
   * @param path - Validated workspace path to probe
   * @param budget - Operation budget for the listing request
   * @returns The marker's modification time (null for a directory implied by its children), or null when nothing is there
   */
  private async directoryListing(
    path: WorkspacePath,
    budget: OperationBudget,
  ): Promise<{ lastModified: string | null } | null> {
    const marker = `${path.key}/`;
    const page = await this.objects.list({ prefix: marker, delimiter: true, maxKeys: 1, budget });
    const first = page.objects[0];
    if (first !== undefined) return { lastModified: first.key === marker ? first.lastModified : null };
    return page.commonPrefixes.length > 0 ? { lastModified: null } : null;
  }
}

/**
 * Decode tool content strictly: well-formed UTF-16 text, or canonical padded base64.
 *
 * @param content - Text supplied by the caller in the declared encoding
 * @param encoding - "utf8" treats `content` as text; "base64" as standard padded base64
 * @returns The decoded bytes
 * @throws {DomainError} INVALID_ENCODING when utf8 text has unpaired surrogates or base64 is malformed, unpadded or non-canonical
 */
export function decodeContent(content: string, encoding: "utf8" | "base64"): Uint8Array {
  if (encoding === "utf8") {
    if (hasUnpairedSurrogate(content))
      throw new DomainError("INVALID_ENCODING", "The content contains unpaired surrogates and is not valid UTF-8.", {
        recovery: "Supply binary content with encoding base64.",
      });
    return Buffer.from(content, "utf8");
  }
  if (content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(content))
    throw new DomainError("INVALID_ENCODING", "The content is not standard padded base64.", {
      recovery: "Encode the bytes with the standard alphabet and '=' padding.",
    });
  const bytes = Buffer.from(content, "base64");
  if (bytes.toString("base64") !== content)
    throw new DomainError("INVALID_ENCODING", "The content is not canonical base64.", {
      recovery: "Encode the bytes with the standard alphabet and '=' padding, with zero unused bits.",
    });
  return bytes;
}

/**
 * Whether `text` has a lone UTF-16 surrogate (String#isWellFormed is outside the ES2022 target).
 *
 * @param text - String scanned code unit by code unit
 * @returns True when a high or low surrogate lacks its partner
 */
function hasUnpairedSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return true;
  }
  return false;
}

function isKind<K extends ContinuationState["kind"]>(
  state: ContinuationState,
  kind: K,
): state is Extract<ContinuationState, { kind: K }> {
  return state.kind === kind;
}

/**
 * Rendered bytes one page item adds to a listing or glob result: its printed
 * line plus one newline.
 *
 * @param item - Entry or path as it will be rendered into the response
 * @returns UTF-8 length of the item's rendered line plus its newline
 */
export function pageItemBytes(item: unknown): number {
  if (typeof item === "string") return textBytes(item) + 1;
  return textBytes(renderFileEntryLine(item)) + 1;
}

/**
 * Plain-text byte budget for a read_file page's content, after the fixed
 * result fields.
 *
 * @param resultBytes - Limit on the rendered plain-text result
 * @param path - Absolute path that will be reported in the result
 * @returns Bytes available to the raw content
 * @throws {DomainError} RESOURCE_UNAVAILABLE when the limit cannot fit the fixed fields and one character
 */
function textContentBudget(resultBytes: number, path: string): number {
  const placeholder = Number.MAX_SAFE_INTEGER;
  const probe = {
    resultKind: "file",
    path,
    encoding: "utf8",
    content: "",
    sizeBytes: placeholder,
    etag: "x".repeat(64),
    lastModified: "2026-12-15T21:28:52.756Z",
    startLine: placeholder,
    endLine: placeholder,
    totalLines: placeholder,
    truncated: true,
    nextOffset: placeholder,
    nextLineCharOffset: placeholder,
    cutLine: placeholder,
  };
  const budget = resultBytes - renderedBytes(probe);
  if (budget < 6)
    throw new DomainError(
      "RESOURCE_UNAVAILABLE",
      `The ${resultBytes}-byte result limit cannot fit a text page for ${path}.`,
      { recovery: "Raise resultBytes." },
    );
  return budget;
}

/**
 * Plain-text byte budget for a tail page's content, after the longest form of
 * the fixed tail-page fields.
 *
 * @param resultBytes - Limit on the rendered plain-text result
 * @param path - Absolute path that will be reported in the result
 * @returns Bytes available to the raw content, line-number prefixes included
 * @throws {DomainError} RESOURCE_UNAVAILABLE when the limit cannot fit the fixed fields and one character
 */
function tailContentBudget(resultBytes: number, path: string): number {
  const placeholder = Number.MAX_SAFE_INTEGER;
  const probe = {
    resultKind: "file",
    path,
    encoding: "utf8",
    from: "end",
    content: "",
    sizeBytes: placeholder,
    etag: "x".repeat(64),
    lastModified: "2026-12-15T21:28:52.756Z",
    startByte: placeholder - 1,
    endByte: placeholder - 1,
    cutLine: true,
    previous: { beforeByte: placeholder },
  };
  const budget =
    resultBytes -
    Math.max(
      renderedBytes({ ...probe, startLine: null, endLine: null, totalLines: null }),
      renderedBytes({ ...probe, startLine: placeholder, endLine: placeholder, totalLines: placeholder }),
      renderedBytes({
        ...probe,
        startLine: placeholder,
        endLine: placeholder,
        totalLines: placeholder,
        cutLine: undefined,
        previous: { offset: placeholder, limit: placeholder },
      }),
    );
  if (budget < 6)
    throw new DomainError(
      "RESOURCE_UNAVAILABLE",
      `The ${resultBytes}-byte result limit cannot fit a text page for ${path}.`,
      { recovery: "Raise resultBytes." },
    );
  return budget;
}

/**
 * Lines in a whole file, counted as the forward pager counts them: one per
 * newline, plus a final line without one.
 *
 * @param bytes - The whole file
 * @returns The line count
 */
function countLines(bytes: Uint8Array): number {
  let count = 0;
  for (let index = bytes.indexOf(10); index !== -1; index = bytes.indexOf(10, index + 1)) count++;
  return count + (bytes.byteLength > 0 && bytes[bytes.byteLength - 1] !== 10 ? 1 : 0);
}

function _concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.byteLength === 0) return right;
  if (right.byteLength === 0) return left;
  const joined = new Uint8Array(left.byteLength + right.byteLength);
  joined.set(left, 0);
  joined.set(right, left.byteLength);
  return joined;
}

/** The content a write read before it, and that read's ETag in stat_file's unquoted form. */
interface PriorRead {
  bytes: Uint8Array;
  etag: string | null;
}

/**
 * The write context a read before the write gives its PUT: the prior content
 * that proves a resend safe, and the ETag an uncertain outcome is compared with.
 *
 * @param prior - What the read returned
 * @returns The `prior` and, when the service sent one, `priorEtag` fields of a write context
 */
function priorContext(prior: PriorRead): Pick<WriteContext, "prior" | "priorEtag"> {
  return { prior: prior.bytes, ...(prior.etag === null ? {} : { priorEtag: prior.etag }) };
}

function shrankDuringTail(path: WorkspacePath, detail: string): DomainError {
  return new DomainError("FILE_CHANGED", `${path.absolute} shrank while it was read: it ${detail}.`, {
    recovery: 'Read from "end" again; paging back with beforeByte assumes earlier bytes do not change, as in a log.',
  });
}

/**
 * Raw bytes one base64 chunk may carry, after the fixed result fields and a
 * continuation token. The size is a multiple of three so independently encoded
 * chunks concatenate into the file's standard padded base64.
 *
 * @param resultBytes - Limit on the rendered plain-text result
 * @param path - Absolute path that will be reported in the result
 * @returns Raw bytes per chunk, at least 3
 * @throws {DomainError} RESOURCE_UNAVAILABLE when the limit cannot fit the fixed fields and one base64 group
 */
function base64ChunkBytes(resultBytes: number, path: string): number {
  const placeholder = Number.MAX_SAFE_INTEGER;
  // A nonempty sample makes the renderer emit its longest byte-range header;
  // subtracting the sample's own base64 bytes leaves the fixed overhead.
  const sample = "QUJD";
  const probe = {
    resultKind: "file",
    path,
    encoding: "base64",
    content: sample,
    sizeBytes: placeholder,
    etag: "x".repeat(64),
    lastModified: "2026-12-15T21:28:52.756Z",
    offsetBytes: placeholder,
    truncated: true,
    continuationToken: TOKEN_PLACEHOLDER,
  };
  const available = resultBytes - (renderedBytes(probe) - textBytes(sample));
  const raw = Math.floor(available / 4) * 3;
  if (raw < 3)
    throw new DomainError(
      "RESOURCE_UNAVAILABLE",
      `The ${resultBytes}-byte result limit cannot fit a base64 chunk for ${path}.`,
      { recovery: "Raise resultBytes." },
    );
  return raw;
}

function changedDuringRead(path: WorkspacePath): DomainError {
  return new DomainError("FILE_CHANGED", `${path.absolute} changed while it was being read.`, {
    recovery: "Start the read again.",
  });
}

/**
 * The `excluded` field of a page: present only when exclusions left something out.
 *
 * @param prefixes - Key prefixes of the subtrees skipped during this call, possibly repeated
 * @returns An object to spread into the result: `{excluded: {count, directories}}`, or nothing
 */
function excludedReport(prefixes: readonly string[]): { excluded?: { count: number; directories: string[] } } {
  const unique = [...new Set(prefixes)];
  if (unique.length === 0) return {};
  return {
    excluded: { count: unique.length, directories: unique.slice(0, EXCLUDED_REPORTED).map(absoluteFromKey) },
  };
}

/** Incremental MD5 of a streamed body that yields a value only when exactly the declared bytes arrived. */
class ContentHash {
  private readonly hash = createHash("md5");
  private received = 0;

  constructor(private readonly declaredBytes: number) {}

  update(chunk: Uint8Array): void {
    this.received += chunk.byteLength;
    this.hash.update(chunk);
  }

  /**
   * The hex digest, once.
   *
   * @returns The MD5 when the bytes seen match the declared size, else null
   */
  digest(): string | null {
    return this.received === this.declaredBytes ? this.hash.digest("hex") : null;
  }
}

/**
 * Normalise an expectedEtag argument to the lowercase content MD5 it must hold.
 *
 * @param raw - The caller's value, optionally in double quotes, in any case
 * @returns 32 lowercase hex digits
 * @throws {DomainError} INVALID_ARGUMENT when the value is not an MD5
 */
function guardValue(raw: string): string {
  const value = raw.replace(/^"(.*)"$/u, "$1");
  if (!/^[0-9a-f]{32}$/iu.test(value))
    throw new DomainError("INVALID_ARGUMENT", "expectedEtag must be a content MD5: 32 hexadecimal digits.", {
      recovery:
        "Pass the Content MD5 that read_file, write_file or edit_file reported for the file; the ETag is not the same value.",
    });
  return value.toLowerCase();
}

/**
 * Validate a path that a write may target.
 *
 * @param raw - Path as the caller wrote it
 * @returns The resolved path
 * @throws {DomainError} IS_DIRECTORY for the root or a trailing slash, RESERVED_PATH for the `.archil` namespace, or a path-policy error
 */
function writablePath(raw: string): WorkspacePath {
  const path = resolveWorkspacePath(raw);
  if (path.key === "") throw isDirectory(path);
  if (raw.endsWith("/"))
    throw new DomainError("IS_DIRECTORY", `${raw} ends with a slash, which names a directory.`, {
      recovery: "Give the path of the file, without a trailing slash.",
    });
  if (isReserved(path))
    throw new DomainError("RESERVED_PATH", `${path.absolute} is in the provider's reserved .archil namespace.`);
  return path;
}

/**
 * Validate a path that `delete_files` may target.
 *
 * @param raw - Path as the caller wrote it
 * @returns The resolved path
 * @throws {DomainError} INVALID_ARGUMENT for the disk root, RESERVED_PATH for the `.archil` namespace, or a path-policy error
 */
function deletablePath(raw: string): WorkspacePath {
  const path = resolveWorkspacePath(raw);
  if (path.key === "")
    throw new DomainError("INVALID_ARGUMENT", "The disk root cannot be deleted. Nothing was deleted.", {
      recovery: "Name the files and directories to delete.",
    });
  if (isReserved(path))
    throw new DomainError("RESERVED_PATH", `${path.absolute} is in the provider's reserved .archil namespace.`);
  return path;
}

function shortPath(path: string): string {
  return path.length > CONFLICT_PATH_CHARS ? `${path.slice(0, CONFLICT_PATH_CHARS)}…` : path;
}

function samplePaths(keys: readonly string[], shown: number): string[] {
  return keys.slice(0, shown).map((key) => shortPath(absoluteFromKey(key)));
}

function fileEntry(object: Pick<ScanEntry, "key" | "sizeBytes" | "lastModified">): FileEntry {
  return {
    path: absoluteFromKey(object.key),
    kind: "file",
    sizeBytes: object.sizeBytes,
    lastModified: object.lastModified,
  };
}

function specialEntry(entry: FileEntry): FileEntry {
  return { path: entry.path, kind: "special", sizeBytes: null, lastModified: entry.lastModified };
}

function directoryEntry(path: string, lastModified: string | null): FileEntry {
  return { path, kind: "directory", sizeBytes: null, lastModified };
}

function directoryStat(path: string, lastModified: string | null): Record<string, unknown> {
  return { resultKind: "file", path, kind: "directory", sizeBytes: null, etag: null, lastModified };
}

function tooLarge(path: WorkspacePath, limit: number, sizeBytes: number | null): DomainError {
  return new DomainError(
    "FILE_TOO_LARGE",
    `${path.absolute} exceeds the ${limit}-byte limit${sizeBytes === null ? "" : ` (${sizeBytes} bytes)`}.`,
  );
}

function isDirectory(path: WorkspacePath): DomainError {
  return new DomainError("IS_DIRECTORY", `${path.absolute} is a directory.`);
}

function notDirectory(path: WorkspacePath, trailingSlash = false): DomainError {
  return new DomainError("NOT_DIRECTORY", `${path.absolute} is a file, not a directory.`, {
    recovery: trailingSlash
      ? "Address the file without the trailing slash."
      : "Use stat_file or read_file for the file, or list its parent directory.",
  });
}

/**
 * NOT_DIRECTORY for a grep root that is a file, pointing at the search that covers just that file.
 *
 * @param path - The root that turned out to be a file
 * @param error - The NOT_DIRECTORY error to reword
 * @returns The error with a recovery naming the parent directory and an include for the file
 */
function grepFileRoot(path: WorkspacePath, error: DomainError): DomainError {
  const slash = path.absolute.lastIndexOf("/");
  const parent = path.absolute.slice(0, slash);
  const name = path.absolute.slice(slash + 1);
  return new DomainError("NOT_DIRECTORY", error.message, {
    recovery: `To search just this file, pass directory ${JSON.stringify(parent)} with include ${JSON.stringify(name)}.`,
  });
}

function notFound(path: WorkspacePath): DomainError {
  return new DomainError("NOT_FOUND", `${path.absolute} does not exist.`);
}

function symlinkInPath(path: WorkspacePath, ancestor: WorkspacePath): DomainError {
  return new DomainError(
    "SYMLINK_NOT_FOLLOWED",
    `${ancestor.absolute} is a symbolic link in the path to ${path.absolute}; the object API cannot read where it points, and the file tools do not follow links.`,
  );
}

/**
 * The error for a path used as a directory that the object API refuses to
 * read: only a symbolic link can be used that way.
 *
 * @param path - Directory path the caller gave
 * @returns SYMLINK_NOT_FOLLOWED naming the path
 */
function symlinkRoot(path: WorkspacePath): DomainError {
  return new DomainError(
    "SYMLINK_NOT_FOLLOWED",
    `${path.absolute} is a symbolic link; the object API cannot read where it points, and the file tools do not follow links.`,
  );
}

function isUnsupported(error: unknown): boolean {
  return error instanceof DomainError && error.code === "UNSUPPORTED_FILE_TYPE";
}

function fileBlocksPath(path: WorkspacePath, ancestor: WorkspacePath): DomainError {
  return new DomainError(
    "NOT_DIRECTORY",
    `${path.absolute} does not exist: ${ancestor.absolute} is a file, not a directory.`,
  );
}

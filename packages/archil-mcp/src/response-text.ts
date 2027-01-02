/**
 * Plain-text rendering of tool results for model-visible MCP content blocks.
 *
 * Results are kept as structured records inside the server so paging and
 * validation stay precise, then rendered here into concise Codex-style text.
 * Every tool's result is rendered without JSON punctuation, result envelopes
 * or non-actionable null/false fields; errors keep their code, message,
 * recovery and context.
 *
 * @summary Codex-style plain-text rendering of every tool result
 */

type Result = Record<string, unknown>;

/** Line used when a list_files page has no entries. */
export const LIST_EMPTY_ENTRY = "(empty)";
/** Line used when a glob page has no paths. */
export const GLOB_EMPTY_PATHS = "Paths: none";
/** Appended to a glob path confirmed as a symbolic link or special file. */
export const GLOB_SPECIAL_SUFFIX = " (symlink or special file)";
/** Header used when a glob page has paths. */
export const GLOB_PATHS_HEADER = "Paths:";
/** Line used when a grep page has no matches. */
export const GREP_EMPTY_MATCHES = "No matches";
/**
 * What a caller should do about each durability state short of its expected
 * outcome, appended after ` — ` to the compact `Durability` line.
 */
export const DURABILITY_ACTIONS: Readonly<Record<"pending" | "unverified" | "failed", string>> = Object.freeze({
  pending: 'read again with the cursor on line 1; until: "exit" waits for it',
  unverified:
    "files this command wrote may be incomplete; check them with stat_file or read_file before relying on them",
  failed: "some of its writes are missing; check the files and write them again before relying on them",
});
/** The `pending` action of a verbose result, whose cursors are on its `Page:` line. */
const VERBOSE_PENDING_ACTION = 'read again with the next cursor on the latest Page: line; until: "exit" waits for it';
/** The `pending` action of a listing entry, which carries no cursor. */
const LISTING_PENDING_ACTION = 'read it with read_process; until: "exit" waits for it';
/**
 * The `pending` action for a record of another server instance: this server
 * holds no connection to it and cannot wait on it, so no cursor or wait is offered.
 */
const GHOST_PENDING_ACTION = "the instance that ran it confirms it; read_process later shows its latest state";
/** Where a line is rendered, which decides how a pending durability tells the caller to read again. */
type LineContext = "result" | "verbose" | "listing";
/** Hint on a running result's quiet time: output sent to a file never reaches the transcript. */
/** Most characters of checkout paths one `Checkout` line names before it counts the rest; the first path is always named. */
const CHECKOUT_LINE_PATH_CHARS = 1024;
const REDIRECT_HINT = "(output redirected to a file is not shown here: read it with read_file)";

/**
 * Render the first line of a `list_processes` result without an operation lookup.
 *
 * @param serverInstanceId - This server instance, whose executions are listed
 * @param listed - Entries on this page
 * @param hidden - Retained executions left out only because completed runs were not asked for
 * @returns The header line
 */
export function renderListingHeader(serverInstanceId: string, listed: number, hidden: number): string {
  const count = listed === 0 ? "none" : `${listed} listed`;
  const hiddenPart = hidden > 0 ? `; ${hidden} completed hidden (includeCompleted: true)` : "";
  return `Executions on this server instance (${serverInstanceId}): ${count}${hiddenPart}`;
}

/**
 * Render one tool result as plain text.
 *
 * @param result - Internal structured result object
 * @returns Model-visible plain-text result
 */
export function renderResult(result: Result): string {
  const kind = str(result, "resultKind");
  if (kind === "error") return renderError(result);
  if (kind === "execution")
    return isVerboseRecord(result) ? renderVerboseExecution(result) : renderCompactExecution(result);
  if (kind === "input") return isVerboseRecord(result) ? renderVerboseInput(result) : renderCompactInput(result);
  if (kind === "listing") return renderListing(result);
  if (kind === "files") return Array.isArray(result.entries) ? renderFileListing(result) : renderGlob(result);
  if (kind === "file") return renderFile(result);
  if (kind === "matches") return renderMatches(result);
  if (kind === "deletion") return renderDeletion(result);
  return renderUnknown(result);
}

/**
 * Render the one-line status of an execution, as it appears on the second
 * line of a compact execution result but without the call's wait or the
 * redirected-output hint: "Running for 42.0s; quiet for 31.2s",
 * "Still starting after 31.0s", "Exited with code 0 in 0.2s".
 *
 * @param state - Execution state fields (status, elapsed seconds, exit code, stop and start details)
 * @returns The status line, without the execution ID or output
 */
export function renderStatusLine(state: Result): string {
  return statusLine(state, STATUS_PLAIN);
}

/**
 * Render one compact list_files entry line.
 *
 * @param entry - File entry returned by list_files
 * @returns A bullet line for the entry
 */
export function renderFileEntryLine(entry: unknown): string {
  const item = isObj(entry) ? entry : {};
  const path = str(item, "path") ?? "";
  const kind = str(item, "kind") ?? "file";
  const details: string[] = [kind === "special" ? "symlink or special file" : kind];
  if (kind === "file") {
    const size = num(item, "sizeBytes");
    if (size !== undefined && size !== null) details.push(bytesPhrase(size));
  }
  const modified = str(item, "lastModified");
  if (modified !== null && modified !== undefined) details.push(`modified ${modified}`);
  return `- ${path} — ${details.join(", ")}`;
}

/**
 * Render one list_processes execution entry, including its indented details.
 *
 * @param entry - Compact or verbose execution record listed by list_processes
 * @returns The entry's rendered text lines joined with newlines
 */
export function renderListingEntry(entry: unknown): string {
  return renderListEntry(entry).join("\n");
}

/**
 * Render the excluded-directory report line, or undefined when absent.
 *
 * @param report - `excluded` field from a listing or glob result
 * @returns One line naming the excluded directories, or undefined
 */
export function renderExcludedReport(report: unknown): string | undefined {
  const value = isObj(report) ? report : undefined;
  if (value === undefined) return undefined;
  const count = num(value, "count");
  const directories = Array.isArray(value.directories)
    ? value.directories.filter((entry): entry is string => typeof entry === "string")
    : [];
  if (count === undefined || count <= 0) return undefined;
  const prefix = `Excluded ${count} ${plural(count, "directory", "directories")}`;
  if (directories.length === 0) return prefix;
  if (directories.length === count) return `${prefix}: ${directories.join(", ")}`;
  return `${prefix} (first ${directories.length}): ${directories.join(", ")}`;
}

/**
 * Render a continuation-token line for list, glob or base64 results.
 *
 * @param token - Opaque continuation token
 * @returns The line telling the caller how to continue
 */
export function renderContinuationToken(token: string): string {
  return `Continue with continuationToken ${token}`;
}

// ── errors ─────────────────────────────────────────────────────────────────

function renderError(result: Result): string {
  const error = isObj(result.error) ? result.error : {};
  const code = str(error, "code") ?? "OUTCOME_UNKNOWN";
  const message = str(error, "message") ?? "The tool call failed.";
  const recovery = str(error, "recovery");
  const lines = [`Error ${code}: ${message}`];
  if (recovery !== undefined && recovery.length > 0) lines.push(`Recovery: ${recovery}`);
  for (const [key, value] of Object.entries(result)) {
    if (key === "resultKind" || key === "error" || value === undefined) continue;
    lines.push(...renderContextField(key, value, 0));
  }
  return lines.join("\n");
}

function renderContextField(key: string, value: unknown, depth: number): string[] {
  const indent = "  ".repeat(depth);
  if (value === null) return [`${indent}${key}: none`];
  if (typeof value === "string") {
    if (!value.includes("\n")) return [`${indent}${key}: ${value}`];
    return [`${indent}${key}:`, ...value.split("\n").map((part) => `${indent}  ${part}`)];
  }
  if (typeof value !== "object") return [`${indent}${key}: ${String(value)}`];
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${indent}${key}: none`];
    const primitive = value.every(
      (item) => item === null || typeof item !== "object" || (typeof item === "string" && !item.includes("\n")),
    );
    if (primitive) {
      return [`${indent}${key}: ${value.map((item) => (item === null ? "none" : String(item))).join(", ")}`];
    }
    return [
      `${indent}${key}:`,
      ...value.flatMap((item) =>
        typeof item === "object" && item !== null && !Array.isArray(item)
          ? Object.entries(item).flatMap(([childKey, child]) => renderContextField(childKey, child, depth + 2))
          : renderContextField("", item, depth + 1).map((line) => line.replace(/^\s*: /u, " ".repeat((depth + 2) * 2))),
      ),
    ];
  }
  const entries = Object.entries(value).filter(([, item]) => item !== undefined);
  if (entries.length === 0) return [`${indent}${key}: none`];
  return [
    `${indent}${key}:`,
    ...entries.flatMap(([childKey, child]) => renderContextField(childKey, child, depth + 1)),
  ];
}

function inlineValue(value: unknown): string {
  if (Array.isArray(value)) return value.map((item) => inlineValue(item)).join(", ");
  if (isObj(value))
    return Object.entries(value)
      .map(([key, item]) => `${key} ${inlineValue(item)}`)
      .join("; ");
  if (typeof value === "string") return value;
  return String(value);
}

// ── compact execution and input ─────────────────────────────────────────────

function renderCompactExecution(result: Result): string {
  const lines: string[] = [];
  const handle = handleLine(result, result.replayed === true);
  if (handle !== undefined) lines.push(handle);
  lines.push(statusLine(result, STATUS_RESULT));
  lines.push(...pageHeaderLines(result));
  const output = compactOutputSection(result);
  if (output !== undefined) lines.push(output);
  return lines.join("\n");
}

function renderCompactInput(result: Result): string {
  const lines: string[] = [];
  const handle = handleLine(result, false);
  if (handle !== undefined) lines.push(handle);
  const writeId = str(result, "writeId") ?? "";
  const delivery = str(result, "deliveryStatus") ?? "";
  const deliveryText = delivery === "indeterminate" ? "delivery indeterminate" : humanWords(delivery);
  let inputLine = `Input ${writeId}${result.replayed === true ? " (replayed)" : ""} ${deliveryText}`;
  const detail = str(result, "detail")?.replace(/\.$/u, "");
  if (detail !== undefined && detail.length > 0) inputLine += `: ${detail}`;
  const status = str(result, "status");
  if (status === "running" || status === "starting") {
    const elapsed = seconds(num(result, "elapsedSeconds") ?? 0);
    inputLine += `; still ${status} (${elapsed} elapsed)`;
    const stdinOpen = bool(result, "stdinOpen");
    if (stdinOpen === true) inputLine += ", stdin open";
    else if (stdinOpen === false) inputLine += ", stdin closed";
  } else {
    inputLine += `; ${statusLine(result, { ...STATUS_RESULT, lowercase: true, separator: ", " })}`;
  }
  lines.push(inputLine);
  lines.push(...pageHeaderLines(result));
  const output = compactOutputSection(result);
  if (output !== undefined) lines.push(output);
  return lines.join("\n");
}

/**
 * The first line of a compact execution or input result: the execution ID as
 * the handle to keep, its label, and the next call or the final marker.
 *
 * @param result - Compact execution or input result
 * @param replayed - Whether to mark a replayed operationId on the handle
 * @returns The handle line, or undefined without an execution ID
 */
function handleLine(result: Result, replayed: boolean): string | undefined {
  const id = str(result, "executionId");
  if (id === undefined) return undefined;
  const label = str(result, "label");
  const head = `Execution ${id}${label ? ` (label: ${label})` : ""}${replayed ? " (replayed)" : ""} is the handle for this run; `;
  const cursor = str(result, "nextCursor");
  const call = `read_process executionId=${id}${cursor === undefined ? "" : ` cursor=${cursor}`}`;
  // Another instance's run has no output here and nothing this server can wait on: only a later read helps.
  if (result.resting !== true && ghost(result))
    return `${head}another live server instance has it: read_process executionId=${id} later shows its latest state`;
  if (result.resting !== true) {
    const status = str(result, "status");
    const until = status === "starting" || status === "running" ? "the end" : "the final state";
    return `${head}next: ${call} (until: "exit" waits for ${until})`;
  }
  const unread = num(result, "unreadBytes") ?? 0;
  return unread > 0 ? `${head}final result; the rest: ${call}` : `${head}final result; nothing after this page`;
}

/**
 * Whether a result describes another server instance's record, which this
 * server holds no output or connection for and cannot wait on.
 *
 * @param result - Execution result or listing entry
 * @returns True for an earlier or other live instance's record
 */
function ghost(result: Result): boolean {
  return result.outputRetained === false;
}

/**
 * The lines between the status and the output of a compact page: the run's
 * facts, the window the page shows, and warnings.
 *
 * @param result - Compact execution or input result
 * @returns The lines, in order
 */
function pageHeaderLines(result: Result): string[] {
  const lines: string[] = [];
  const run = runLine(result);
  if (run !== undefined) lines.push(run);
  const window = windowLine(result);
  if (window !== undefined) lines.push(window);
  lines.push(...stateDetailLines(result, "", "result"));
  return lines;
}

/**
 * The `Run:` line: the resources the run got and its operationId.
 *
 * @param result - Compact result or listing entry
 * @returns The line, or undefined when the result does not carry the run's facts
 */
function runLine(result: Result): string | undefined {
  const operation = str(result, "operationId");
  const resources = isObj(result.resources) ? result.resources : undefined;
  if (operation === undefined || resources === undefined) return undefined;
  const vcpu = num(resources, "vcpuCount");
  const mem = num(resources, "memSizeMib");
  return `Run: ${vcpu ?? "?"} vCPU, ${mem ?? "?"} MiB; operationId ${operation}`;
}

/**
 * The `Shown:` line of a partial page: which transcript bytes it holds, what
 * it left out and the calls that read the rest and the end.
 *
 * @param result - Compact execution or input result
 * @returns The line, or undefined when the page shows all retained output from the earliest byte
 */
function windowLine(result: Result): string | undefined {
  const from = num(result, "shownFrom");
  const to = num(result, "shownTo");
  const end = num(result, "outputEnd");
  if (from === undefined || to === undefined || end === undefined) return undefined;
  const start = num(result, "outputStart") ?? 0;
  const skipped = num(result, "skippedBytes") ?? 0;
  const unread = num(result, "unreadBytes") ?? 0;
  const tail = isObj(result.tail) ? result.tail : undefined;
  if (skipped <= 0 && start <= 0 && unread <= 0 && tail === undefined) return undefined;
  let shown = `Shown: bytes ${from}–${to} of ${end}`;
  if (tail !== undefined) {
    const tailFrom = num(tail, "from") ?? to;
    const tailTo = num(tail, "to") ?? end;
    shown += `, then the last ${tailTo - tailFrom} bytes (${tailFrom}–${tailTo}) after the "${tailMarker(tail, to)}" marker`;
  }
  const clauses = [shown];
  if (skipped > 0)
    clauses.push(
      `the ${skipped} earlier ${start > 0 ? "retained " : ""}bytes are not shown (from: "start" reads them)`,
    );
  if (start > 0) clauses.push(`output before byte ${start} was dropped (see Output loss)`);
  if (tail !== undefined) clauses.push("rest: the call on line 1");
  else if (unread > 0) {
    const shownBefore = num(result, "unreadShownBefore") ?? 0;
    const earlier = shownBefore > 0 ? ` (the last ${shownBefore} of them were shown as an earlier result's tail)` : "";
    clauses.push(`${unread} bytes after are unread${earlier}; rest: the call on line 1`);
  }
  if (tail !== undefined || unread > 0)
    clauses.push(`end: read_process executionId=${str(result, "executionId") ?? ""} from: "end"`);
  return clauses.join("; ");
}

/**
 * The line that separates a head page from the tail carried after it.
 *
 * @param tail - The result's tail section
 * @param headEnd - Transcript position just past the head page
 * @returns The marker text, naming the gap and whether a line break was added before it
 */
function tailMarker(tail: Result, headEnd: number): string {
  const gap = (num(tail, "from") ?? headEnd) - headEnd;
  return `[… ${gap} bytes not shown${tail.lineBreakAdded === true ? "; line break added" : ""} …]`;
}

interface StatusOptions {
  lowercase: boolean;
  separator: string;
  includeOutputBytes: boolean;
  /** Keep skipped and unread byte counts on the status line, as verbose records do. */
  paging: boolean;
  /** Add the redirected-output hint to a running result's quiet time. */
  hints: boolean;
  /** Name the list_processes lookup on an unknown outcome; a listing is that lookup, so it omits it. */
  lookup: boolean;
}

/** A compact result's status line. */
const STATUS_RESULT: StatusOptions = {
  lowercase: false,
  separator: "; ",
  includeOutputBytes: false,
  paging: false,
  hints: true,
  lookup: true,
};
/** The task status message: the status line without hints. */
const STATUS_PLAIN: StatusOptions = { ...STATUS_RESULT, hints: false };
/** A compact listing entry's state line. */
const STATUS_LISTING: StatusOptions = {
  lowercase: true,
  separator: ", ",
  includeOutputBytes: true,
  paging: false,
  hints: false,
  lookup: false,
};
/** A verbose record's `Status:` line. */
const STATUS_VERBOSE: StatusOptions = { ...STATUS_PLAIN, paging: true };

function statusLine(result: Result, options: StatusOptions): string {
  const parts = statusParts(result, options);
  if (!options.lowercase) return parts.join(options.separator);
  return parts.map((part, index) => (index === 0 ? lowerFirst(part) : part)).join(options.separator);
}

/** How a status line says whether a requested stop reached the command. */
const STOP_DELIVERY: Readonly<Record<string, string>> = {
  delivered: "delivered",
  notDelivered: "not delivered: no live connection to the command",
  failed: "sending it failed",
};
/** Why a stop of another live server instance's command was not delivered. */
const PEER_NOT_DELIVERED = "not delivered: another live server instance runs it, and only that instance can stop it";

/**
 * What to do before running a command whose outcome is unknown again. A
 * caller-set operationId rejoins the run through exec_command; a generated
 * one only finds it, since the caller could not have passed it, so a rerun
 * starts a second command. Not knowing which (another instance's record)
 * keeps the plain lookup.
 *
 * @param operation - The execution's operationId, when the result carries it
 * @param set - `operationIdSet` from the result: true, false, or absent when unknown
 * @returns The clause to append after "the command may have run"
 */
function unknownNextStep(operation: string | undefined, set: unknown): string {
  if (operation === undefined) return " — check before running it again";
  if (set === true)
    return ` — look it up with list_processes operationId=${operation}, then call exec_command with the same operationId and arguments to rejoin it rather than start a second run`;
  if (set === false)
    return ` — no operationId was set, so a rerun starts a second command: check the command's side effects first (the server generated ${operation}, which list_processes operationId=${operation} still finds)`;
  return ` — look it up with list_processes operationId=${operation} before running it again`;
}

function statusParts(result: Result, options: StatusOptions): string[] {
  const status = str(result, "status") ?? "unknown";
  const elapsed = seconds(num(result, "elapsedSeconds") ?? 0);
  const exitCode = nullableNum(result, "exitCode");
  const stopReason = str(result, "stopReason");
  const stopRequested = str(result, "stopRequested");
  const startError = isObj(result.startError) ? result.startError : undefined;
  const startingFor = num(result, "startingForSeconds");
  const exitReason = str(result, "exitReason");
  const parts: string[] = [];
  if (status === "starting") {
    if (startingFor !== undefined) parts.push(`Still starting after ${seconds(startingFor)}`);
    else parts.push(`Starting for ${elapsed}`);
  } else if (status === "running") {
    parts.push(`Running for ${elapsed}`);
    const waited = num(result, "waitedSeconds");
    if (waited !== undefined) parts.push(`waited ${seconds(waited)}`);
    const quiet = num(result, "quietSeconds");
    if (quiet !== undefined) {
      const phrase = result.outputSeen === false ? "no output yet" : `quiet for ${seconds(quiet)}`;
      parts.push(options.hints ? `${phrase} ${REDIRECT_HINT}` : phrase);
    }
  } else if (status === "failedToStart") {
    const code = startError === undefined ? undefined : str(startError, "code");
    const message = startError === undefined ? undefined : str(startError, "message");
    let phrase = "Failed to start";
    if (code !== undefined && message !== undefined && message.length > 0)
      phrase = `Failed to start: ${code} — ${withoutFinalStop(message)}`;
    else if (code !== undefined) phrase = `Failed to start: ${code}`;
    parts.push(`${phrase}; the command did not run`);
  } else if (status === "unknown") {
    const operation = str(result, "operationId");
    let phrase = `Outcome unknown after ${elapsed}${exitReason === undefined ? "" : `: ${withoutFinalStop(exitReason)}`}; the command may have run`;
    if (options.lookup) phrase += unknownNextStep(operation, result.operationIdSet);
    parts.push(phrase);
  } else {
    if (stopReason !== undefined) {
      let phrase: string;
      if (stopReason === "user") phrase = `Stopped on request after ${elapsed}`;
      else if (stopReason === "timeout") phrase = `Stopped on timeout after ${elapsed}`;
      else if (stopReason === "shutdown") phrase = `Stopped by server shutdown after ${elapsed}`;
      else if (stopReason === "interrupted") phrase = `Stopped unexpectedly after ${elapsed}`;
      else phrase = `Stopped after ${elapsed} (${stopReason})`;
      if (exitCode !== null && exitCode !== undefined) {
        if (exitCode === -1) phrase += " by signal";
        else if (exitCode >= 0) phrase += ` with exit code ${exitCode}`;
      }
      parts.push(phrase);
    } else if (exitCode === -1) {
      parts.push(
        exitReason === undefined
          ? `Ended by signal (exit code -1) after ${elapsed}`
          : `Ended by signal (exit code -1) after ${elapsed}: ${exitReason}`,
      );
    } else if (exitCode !== null && exitCode !== undefined) {
      parts.push(
        exitReason === undefined
          ? `Exited with code ${exitCode} in ${elapsed}`
          : `Exited with code ${exitCode} in ${elapsed}: ${exitReason}`,
      );
    } else {
      parts.push(`Exited after ${elapsed}`);
    }
  }
  const sinceContact = num(result, "sinceContactSeconds");
  if (status === "unknown" && sinceContact !== undefined) parts.push(`last contact ${seconds(sinceContact)} ago`);
  if (result.earlierInstance === true) parts.push("from an earlier server instance, no output kept");
  else if (result.outputRetained === false) parts.push("from another live server instance, no output kept");
  if (result.timeoutReached === true && stopReason !== "timeout") parts.push("timeout reached");
  if (stopRequested !== undefined && (stopReason === undefined || stopRequested !== stopReason)) {
    const delivery = str(result, "stopDelivery");
    // Another live instance holds the connection to its own command; only that instance can stop it.
    const peer = result.outputRetained === false && result.earlierInstance !== true;
    const reason =
      delivery === "notDelivered" && peer ? PEER_NOT_DELIVERED : delivery && (STOP_DELIVERY[delivery] ?? delivery);
    parts.push(`stop requested: ${stopRequested}${reason === undefined ? "" : ` (${reason})`}`);
  }
  const stdinOpen = bool(result, "stdinOpen");
  if (stdinOpen === true) parts.push("stdin open");
  else if (stdinOpen === false && (status === "starting" || status === "running")) parts.push("stdin closed");
  if (options.paging) {
    const skipped = num(result, "skippedBytes");
    if (skipped !== undefined && skipped > 0) parts.push(`${skipped} earlier bytes skipped (from: "start" reads them)`);
    const unread = num(result, "unreadBytes");
    if (unread !== undefined && unread > 0) parts.push(`${unread} bytes unread`);
  }
  if (options.includeOutputBytes) {
    const total = num(result, "totalOutputBytes");
    if (total !== undefined && total > 0) parts.push(`${total} bytes output`);
  }
  return parts;
}

/**
 * The `Checkout` line: the paths an execution checked out and, once it has
 * one, whether Archil's listing confirms them released.
 *
 * @param checkout - The result's `checkout` field
 * @returns The line, or undefined when the execution requested no checkout
 */
function checkoutLine(checkout: unknown): string | undefined {
  if (!isObj(checkout) || !Array.isArray(checkout.paths)) return undefined;
  const paths = checkoutPathsText(checkout.paths.filter((path): path is string => typeof path === "string"));
  const hold = isObj(checkout.hold) ? checkout.hold : undefined;
  const state = hold === undefined ? undefined : str(hold, "state");
  let text: string | undefined;
  if (state === "held") text = "held";
  else if (state === "released") text = "released";
  else if (state === "releasing") text = `releasing (checking until ${str(hold ?? {}, "checkingUntil") ?? "unknown"})`;
  else if (state === "releaseUnconfirmed") text = `release unconfirmed: ${str(hold ?? {}, "reason") ?? "unknown"}`;
  return text === undefined ? `Checkout: ${paths}` : `Checkout: ${paths} — ${text}`;
}

/**
 * The paths of a `Checkout` line: every path while they fit
 * {@link CHECKOUT_LINE_PATH_CHARS}, otherwise the first ones that do (always
 * the first) and a count of the rest. Sixteen paths of nearly 4 KB, which a
 * call may name, would otherwise make one line larger than a whole result.
 *
 * @param paths - The execution's checkout paths, in order
 * @returns The paths joined with commas, and `and N more paths` when some are left out
 */
function checkoutPathsText(paths: readonly string[]): string {
  const shown: string[] = [];
  let length = 0;
  for (const path of paths) {
    const next = length + (shown.length === 0 ? 0 : 2) + path.length;
    if (shown.length > 0 && next > CHECKOUT_LINE_PATH_CHARS) break;
    shown.push(path);
    length = next;
  }
  const rest = paths.length - shown.length;
  return rest === 0
    ? shown.join(", ")
    : `${shown.join(", ")} and ${String(rest)} more ${rest === 1 ? "path" : "paths"}`;
}

/**
 * The `Checkouts` block of a listing with `includeCheckouts`: every hold
 * Archil lists, or why the listing is unavailable, never "none" for a failure.
 *
 * @param checkouts - The listing's `checkouts` field
 * @returns The block's lines; empty when the listing has no such field
 */
function renderCheckouts(checkouts: unknown): string[] {
  if (!isObj(checkouts)) return [];
  if (str(checkouts, "status") !== "listed")
    return [`Checkouts: listing unavailable (${str(checkouts, "reason") ?? "unknown reason"})`];
  const entries = Array.isArray(checkouts.entries) ? checkouts.entries.filter(isObj) : [];
  const more = num(checkouts, "more") ?? 0;
  if (entries.length === 0 && more === 0) return ["Checkouts: none"];
  const lines = [`Checkouts: ${entries.length} listed${more > 0 ? `, ${more} more not shown` : ""}`];
  for (const entry of entries) lines.push(renderCheckoutEntry(entry));
  return lines;
}

/**
 * One line of the `Checkouts` block. A pending entry is queued, not held;
 * the implicit mount-root delegation is described rather than attributed.
 *
 * @param entry - A listed hold: path, state and holder
 * @returns `- <path> (<state>, held by <holder>)`, `queued by` for a pending entry
 */
function renderCheckoutEntry(entry: Result): string {
  const state = str(entry, "state") ?? "unknown";
  const path = str(entry, "path") ?? "unknown";
  const named = str(entry, "holder");
  if (named === "implicit mount-root delegation")
    return `- ${path} (${state}, implicit mount-root delegation of a writing mount; does not block the file tools)`;
  const holder = isObj(entry.holder)
    ? `${str(entry.holder, "executionId") ?? "unknown"}${str(entry.holder, "label") === undefined ? "" : ` "${str(entry.holder, "label")}"`}`
    : (named ?? "another client");
  return `- ${path} (${state}, ${state === "pending" ? "queued" : "held"} by ${holder})`;
}

function stateDetailLines(result: Result, indent: string, context: LineContext): string[] {
  const lines: string[] = [];
  if (isObj(result.cleanup)) {
    const status = humanWords(str(result.cleanup, "status") ?? "unknown");
    const detail = str(result.cleanup, "detail");
    lines.push(`${indent}Cleanup ${status}${detail ? `: ${lowerLeadingArticle(detail)}` : ""}`);
  }
  if (isObj(result.durability)) lines.push(`${indent}${durabilityLine(result.durability, context, ghost(result))}`);
  const checkout = checkoutLine(result.checkout);
  if (checkout !== undefined) lines.push(`${indent}${checkout}`);
  if (isObj(result.outputLoss)) {
    const reason = humanWords(str(result.outputLoss, "reason") ?? "unknown");
    const dropped = num(result.outputLoss, "droppedBytes") ?? 0;
    const exact = bool(result.outputLoss, "exact");
    lines.push(`${indent}Output loss: ${exact === false ? "~" : ""}${dropped} bytes dropped (${reason})`);
  }
  return lines;
}

/**
 * A `Durability` line, with what to do about a state short of its expected outcome.
 *
 * @param durability - The durability state and detail
 * @param context - Where the line is rendered, which decides the pending action's wording
 * @param foreign - Whether the record belongs to another server instance, which this one cannot wait on
 * @returns The line, without indentation
 */
function durabilityLine(durability: Result, context: LineContext, foreign: boolean): string {
  const key = str(durability, "status") ?? "unknown";
  const detail = str(durability, "detail");
  let action: string | undefined;
  if (key === "pending")
    action = foreign
      ? GHOST_PENDING_ACTION
      : context === "listing"
        ? LISTING_PENDING_ACTION
        : context === "verbose"
          ? VERBOSE_PENDING_ACTION
          : DURABILITY_ACTIONS.pending;
  else if (key === "unverified" || key === "failed") action = DURABILITY_ACTIONS[key];
  if (action === undefined) return `Durability ${humanWords(key)}${detail ? `: ${lowerLeadingArticle(detail)}` : ""}`;
  return `Durability ${humanWords(key)}${detail ? `: ${withoutFinalStop(lowerLeadingArticle(detail))}` : ""} — ${action}`;
}

function compactOutputSection(result: Result): string | undefined {
  const events = textEvents(result.output);
  const tail = isObj(result.tail) ? result.tail : undefined;
  const tailEvents = tail === undefined ? [] : textEvents(tail.output);
  if (events.length === 0 && tailEvents.length === 0) return undefined;
  const labelled = new Set([...events, ...tailEvents].map((event) => event.stream)).size > 1;
  let body = streamText(events, labelled);
  if (tail !== undefined) {
    if (body.length > 0 && !body.endsWith("\n")) body += "\n";
    body += `${tailMarker(tail, num(result, "shownTo") ?? 0)}\n${streamText(tailEvents, labelled)}`;
  }
  return `Output:\n${body}`;
}

function textEvents(output: unknown): { stream: string; data: string }[] {
  if (!Array.isArray(output)) return [];
  const events: { stream: string; data: string }[] = [];
  for (const item of output) {
    if (!isObj(item)) continue;
    const data = str(item, "data");
    if (data === undefined || data.length === 0) continue;
    events.push({ stream: str(item, "stream") ?? "stdout", data });
  }
  return events;
}

/**
 * Join output events, starting each run of one stream with its label when streams are interleaved.
 *
 * @param events - Output events in order
 * @param labelled - Whether to label stream runs
 * @returns The output text
 */
function streamText(events: readonly { stream: string; data: string }[], labelled: boolean): string {
  if (!labelled) return events.map((event) => event.data).join("");
  let body = "";
  let previous: string | undefined;
  for (const event of events) {
    if (event.stream !== previous) {
      if (body.length > 0 && !body.endsWith("\n")) body += "\n";
      body += `[${event.stream}]\n`;
      previous = event.stream;
    }
    body += event.data;
  }
  return body;
}

// ── verbose execution and input ─────────────────────────────────────────────

function renderVerboseExecution(result: Result): string {
  const lines: string[] = [];
  const id = str(result, "executionId");
  if (id !== undefined) lines.push(`Execution: ${id}${result.replayed === true ? " (replayed)" : ""}`);
  lines.push(...verboseLines(result, "", "verbose"));
  const output = verboseOutputSection(result, "");
  if (output !== undefined) lines.push(output);
  return lines.join("\n");
}

function renderVerboseInput(result: Result): string {
  const lines: string[] = [];
  const id = str(result, "executionId");
  if (id !== undefined) lines.push(`Execution: ${id}`);
  const writeId = str(result, "writeId") ?? "";
  const delivery = humanWords(str(result, "deliveryStatus") ?? "");
  let input = `Input ${writeId}${result.replayed === true ? " (replayed)" : ""} ${delivery}`;
  const accepted = num(result, "bytesAccepted");
  if (accepted !== undefined) input += `, ${accepted} ${plural(accepted, "byte", "bytes")} accepted`;
  if (result.closeStdin === true) input += ", close stdin";
  const detail = str(result, "detail");
  if (detail !== undefined && detail.length > 0) input += ` — ${detail}`;
  lines.push(input);
  lines.push(...verboseLines(result, "", "verbose"));
  const output = verboseOutputSection(result, "");
  if (output !== undefined) lines.push(output);
  return lines.join("\n");
}

function verboseLines(result: Result, indent: string, context: LineContext): string[] {
  const lines: string[] = [];
  if (result.operationId !== undefined || result.serverInstanceId !== undefined) {
    const parts: string[] = [];
    const operation = str(result, "operationId");
    const server = str(result, "serverInstanceId");
    if (operation !== undefined) parts.push(`operation ${operation}`);
    if (server !== undefined) parts.push(`server ${server}`);
    if (parts.length > 0) lines.push(`${indent}Record: ${parts.join("; ")}`);
  }
  const label = str(result, "label");
  const command = str(result, "commandSummary");
  if (command !== undefined) lines.push(`${indent}Command: ${command}${label ? ` (label: ${label})` : ""}`);
  const cwd = str(result, "cwd");
  if (cwd !== undefined) lines.push(`${indent}CWD: ${cwd}`);
  if (isObj(result.resources)) {
    const resources = result.resources;
    const vcpu = num(resources, "vcpuCount");
    const mem = num(resources, "memSizeMib");
    const bits: string[] = [];
    if (vcpu !== undefined) bits.push(`${vcpu} vCPU`);
    if (mem !== undefined) bits.push(`${mem} MiB`);
    const timeout = num(result, "timeoutSeconds");
    if (timeout !== undefined) bits.push(`timeout ${timeout}s`);
    if (bits.length > 0) lines.push(`${indent}Resources: ${bits.join(", ")}`);
  }
  const times: string[] = [];
  const createdAt = nullableStr(result, "createdAt");
  const startedAt = nullableStr(result, "startedAt");
  const exitedAt = nullableStr(result, "exitedAt");
  const deadlineAt = nullableStr(result, "deadlineAt");
  if (createdAt !== undefined) times.push(`accepted ${createdAt ?? "unknown"}`);
  if (startedAt !== undefined) times.push(`started ${startedAt ?? "not yet"}`);
  if (exitedAt !== undefined) times.push(`exited ${exitedAt ?? "not yet"}`);
  if (deadlineAt !== undefined) times.push(`deadline ${deadlineAt ?? "unknown"}`);
  if (times.length > 0) lines.push(`${indent}Times: ${times.join("; ")}`);
  lines.push(
    `${indent}Status: ${statusLine(result, context === "listing" ? { ...STATUS_VERBOSE, lookup: false } : STATUS_VERBOSE)}`,
  );
  const exitReason = str(result, "exitReason");
  const status = str(result, "status");
  const exitCode = nullableNum(result, "exitCode");
  const stopReason = str(result, "stopReason");
  // The status line already carries the reason of an unknown outcome and of an exit code reported without a stop.
  const inStatusLine =
    status === "unknown" || (stopReason === undefined && exitCode !== null && exitCode !== undefined);
  if (
    exitReason !== undefined &&
    !inStatusLine &&
    !(stopReason !== undefined && exitReason === "The command and its environment were stopped on request.")
  )
    lines.push(`${indent}Exit reason: ${exitReason}`);
  if (isObj(result.startError) && status !== "failedToStart") {
    const code = str(result.startError, "code");
    const message = str(result.startError, "message");
    const detail =
      code !== undefined && message !== undefined && message.length > 0
        ? `${code} — ${message}`
        : (code ?? message ?? "unknown");
    lines.push(`${indent}Start error: ${detail}`);
  }
  const flags: string[] = [];
  if (result.terminal === true) flags.push("terminal output");
  if (result.outputClosed === true) flags.push("output closed");
  if (result.completionConfirmed === true) flags.push("completion confirmed");
  if (result.invalidUtf8Observed === true) flags.push("invalid UTF-8 observed");
  if (flags.length > 0) lines.push(`${indent}Flags: ${flags.join("; ")}`);
  if (result.cleanup !== undefined && isObj(result.cleanup)) {
    const cleanupStatus = humanWords(str(result.cleanup, "status") ?? "unknown");
    const detail = str(result.cleanup, "detail");
    lines.push(`${indent}Cleanup ${cleanupStatus}${detail ? `: ${lowerLeadingArticle(detail)}` : ""}`);
  }
  if (result.durability !== undefined && isObj(result.durability))
    lines.push(`${indent}${durabilityLine(result.durability, context, ghost(result))}`);
  const checkout = checkoutLine(result.checkout);
  if (checkout !== undefined) lines.push(`${indent}${checkout}`);
  if (isObj(result.outputLoss)) {
    const reason = humanWords(str(result.outputLoss, "reason") ?? "unknown");
    const dropped = num(result.outputLoss, "droppedBytes") ?? 0;
    const exact = bool(result.outputLoss, "exact");
    lines.push(`${indent}Output loss: ${exact === false ? "~" : ""}${dropped} bytes dropped (${reason})`);
  }
  if (isObj(result.retention)) {
    const retention = result.retention;
    const target = num(retention, "targetSeconds");
    const expires = str(retention, "expiresAt");
    const expired = bool(retention, "expired");
    const bits: string[] = [];
    if (target !== undefined) bits.push(`${target}s`);
    if (expires !== undefined) bits.push(`expires ${expires}`);
    if (expired === true) bits.push("expired");
    if (bits.length > 0) lines.push(`${indent}Retention: ${bits.join("; ")}`);
  }
  if (result.readFromCursor !== undefined || result.earliestCursor !== undefined || result.outputBytes !== undefined) {
    const page: string[] = [];
    const total = num(result, "totalOutputBytes");
    const outputBytes = num(result, "outputBytes");
    if (total !== undefined) page.push(`total ${bytesPhrase(total)}`);
    if (outputBytes !== undefined) page.push(`page ${bytesPhrase(outputBytes)}`);
    const readFrom = str(result, "readFromCursor");
    const next = str(result, "nextCursor");
    const earliest = str(result, "earliestCursor");
    const latest = str(result, "latestCursor");
    if (readFrom !== undefined) page.push(`read from ${readFrom}`);
    if (next !== undefined) page.push(`next ${next}`);
    if (earliest !== undefined) page.push(`earliest ${earliest}`);
    if (latest !== undefined) page.push(`latest ${latest}`);
    const skipped = num(result, "skippedBytes");
    if (skipped !== undefined && skipped > 0) page.push(`skipped ${bytesPhrase(skipped)}`);
    const unread = num(result, "unreadBytes");
    if (unread !== undefined && unread > 0) page.push(`unread ${bytesPhrase(unread)}`);
    const wait = num(result, "effectiveWaitSeconds");
    if (wait !== undefined && wait > 0) page.push(`wait up to ${wait}s`);
    if (result.observationComplete === true) page.push("observation complete");
    if (page.length > 0) lines.push(`${indent}Page: ${page.join("; ")}`);
  }
  return lines;
}

function verboseOutputSection(result: Result, indent: string): string | undefined {
  const output = result.output;
  if (!Array.isArray(output)) return undefined;
  const events: { stream: string; data: string; sequence?: number; offset?: number }[] = [];
  for (const item of output) {
    if (!isObj(item)) continue;
    const data = str(item, "data");
    if (data === undefined || data.length === 0) continue;
    const sequence = num(item, "sequence");
    const offset = num(item, "offset");
    events.push({
      stream: str(item, "stream") ?? "stdout",
      data,
      ...(sequence === undefined ? {} : { sequence }),
      ...(offset === undefined ? {} : { offset }),
    });
  }
  if (events.length === 0) return `${indent}Output: none`;
  let section = `${indent}Output:`;
  for (const [index, event] of events.entries()) {
    const meta = [
      `event ${index + 1}`,
      event.stream,
      ...(event.sequence === undefined ? [] : [`sequence ${event.sequence}`]),
      ...(event.offset === undefined ? [] : [`byte offset ${event.offset}`]),
      `${Buffer.byteLength(event.data, "utf8")} bytes`,
    ];
    const previous = events[index - 1];
    if (index === 0) section += "\n";
    else if (previous === undefined || !previous.data.endsWith("\n")) section += "\n";
    section += `${indent}${meta.join(", ")}:\n${indent}${event.data}`;
  }
  return section;
}

// ── list_processes ──────────────────────────────────────────────────────────

function renderListing(result: Result): string {
  const lines: string[] = [];
  const workspaceRoot = str(result, "workspaceRoot");
  if (workspaceRoot !== undefined) lines.push(`Workspace root: ${workspaceRoot}`);
  const contract = str(result, "contract");
  if (contract !== undefined) lines.push(`Contract: ${contract}`);
  if (isObj(result.defaults)) {
    const defaults = result.defaults;
    const bits: string[] = [];
    const cwd = str(defaults, "cwd");
    const toolsDir = str(defaults, "toolsDir");
    const vcpu = num(defaults, "vcpuCount");
    const mem = num(defaults, "memSizeMib");
    const timeout = num(defaults, "timeoutSeconds");
    const user = str(defaults, "user");
    if (cwd !== undefined) bits.push(`cwd ${cwd}`);
    if (toolsDir !== undefined) bits.push(`tools ${toolsDir}`);
    if (vcpu !== undefined) bits.push(`${vcpu} vCPU`);
    if (mem !== undefined) bits.push(`${mem} MiB`);
    if (timeout !== undefined) bits.push(`${timeout}s timeout`);
    if (isObj(defaults.image)) {
      const baseImage = str(defaults.image, "baseImage");
      const imageId = str(defaults.image, "imageId");
      if (baseImage !== undefined) bits.push(`image baseImage ${baseImage}`);
      else if (imageId !== undefined) bits.push(`image imageId ${imageId}`);
    }
    if (user !== undefined) bits.push(`user ${user}`);
    if (bits.length > 0) lines.push(`Defaults: ${bits.join("; ")}`);
  }
  if (isObj(result.capabilities)) {
    const caps = result.capabilities;
    const bits: string[] = [];
    if (caps.stdin === true) bits.push("stdin");
    if (isObj(caps.terminal)) {
      const cols = num(caps.terminal, "cols");
      const rows = num(caps.terminal, "rows");
      if (caps.terminal.supported === true) bits.push(`terminal ${cols ?? "?"}x${rows ?? "?"}`);
    }
    if (bits.length > 0) lines.push(`Capabilities: ${bits.join("; ")}`);
  }
  if (isObj(result.limits)) {
    const entries = Object.entries(result.limits).filter(
      (entry): entry is [string, number] => typeof entry[1] === "number",
    );
    if (entries.length > 0) lines.push(`Limits: ${entries.map(([key, value]) => `${key} ${value}`).join(", ")}`);
  }
  if (isObj(result.operation)) {
    const operation = result.operation;
    const operationId = str(operation, "operationId") ?? "";
    const status = str(operation, "status") ?? "unknown";
    if (status === "found" && operation.execution !== undefined) {
      lines.push(`Operation ${operationId}: found on this server instance`);
      lines.push(...renderListEntry(operation.execution));
    } else if (status === "notFound") {
      lines.push(
        `Operation ${operationId}: not found on this server instance (a missing record does not prove the command never ran)`,
      );
    } else if (status === "expired") {
      lines.push(
        `Operation ${operationId}: expired on this server instance (its record was discarded; this does not prove the command never ran)`,
      );
    } else {
      lines.push(`Operation ${operationId}: ${status}`);
    }
  }
  const executions = Array.isArray(result.executions) ? result.executions : [];
  if (result.operation === undefined) {
    lines.push(
      renderListingHeader(
        str(result, "serverInstanceId") ?? "",
        executions.length,
        num(result, "hiddenCompleted") ?? 0,
      ),
    );
    for (const execution of executions) lines.push(...renderListEntry(execution));
  }
  lines.push(...renderCheckouts(result.checkouts));
  const continuation = str(result, "continuationToken");
  if (continuation !== undefined) lines.push(renderContinuationToken(continuation));
  return lines.join("\n");
}

function renderListEntry(entry: unknown): string[] {
  const item = isObj(entry) ? entry : {};
  if (isVerboseRecord(item)) {
    const lines: string[] = [];
    const id = str(item, "executionId") ?? "";
    const label = str(item, "label");
    const command = str(item, "commandSummary");
    lines.push(`- ${id}${label ? ` (${label})` : ""}${command !== undefined ? `: ${command}` : ""}`);
    const recordLines = verboseLines(item, "  ", "listing");
    // Drop duplicate identity/command lines already shown in the bullet.
    const status = recordLines.find((line) => line.startsWith("  Status:"));
    const details = recordLines.filter((line) => !line.startsWith("  Command:") && !line.startsWith("  Status:"));
    if (status !== undefined) details.unshift(status);
    lines.push(...details);
    return lines;
  }
  const id = str(item, "executionId") ?? "";
  const label = str(item, "label");
  const command = str(item, "commandSummary");
  const lines = [`- ${id}${label ? ` (${label})` : ""}${command !== undefined ? `: ${command}` : ""}`];
  lines.push(`  ${statusLine(item, STATUS_LISTING)}`);
  const run = runLine(item);
  if (run !== undefined) lines.push(`  ${run}`);
  lines.push(...stateDetailLines(item, "  ", "listing"));
  return lines;
}

// ── file tools ──────────────────────────────────────────────────────────────

function renderFile(result: Result): string {
  const encoding = str(result, "encoding");
  if (encoding === "base64") return renderBase64File(result);
  if (encoding === "utf8") return renderTextFile(result);
  if (result.kind !== undefined) return renderStatFile(result);
  if (Array.isArray(result.changedLines) || result.replacements !== undefined) return renderEditFile(result);
  return renderWrittenFile(result);
}

function renderTextFile(result: Result): string {
  if (result.from === "end") return renderTailPage(result);
  const lines: string[] = [];
  const path = str(result, "path") ?? "";
  lines.push(`Path: ${path}`);
  const startLine = num(result, "startLine") ?? 1;
  const endLine = num(result, "endLine") ?? startLine - 1;
  const totalLines = nullableNum(result, "totalLines");
  const sizeBytes = nullableNum(result, "sizeBytes");
  const range = formatLineRange(startLine, endLine, totalLines);
  const size = sizeBytes === null || sizeBytes === undefined ? undefined : bytesPhrase(sizeBytes);
  lines.push(size === undefined ? range : `${range}, ${size}`);
  const etag = str(result, "etag");
  if (etag !== null && etag !== undefined) lines.push(`ETag: ${etag}`);
  lines.push(...contentMd5Line(result));
  const modified = str(result, "lastModified");
  if (modified !== null && modified !== undefined) lines.push(`Modified: ${modified}`);
  if (result.truncated === true) lines.push(...fileContinuationLines(result));
  const content = str(result, "content") ?? "";
  lines.push("Content:");
  lines.push(content);
  return lines.join("\n");
}

/**
 * Render a `read_file` page read from the end: which lines or bytes it holds,
 * what the read saw, and the call that reads the page before it.
 *
 * @param result - A read_file answer to a from "end" call, with byte positions and optional line numbers
 * @returns Path, range, what the read saw, the earlier-lines call and the content, one per line
 */
function renderTailPage(result: Result): string {
  const path = str(result, "path") ?? "";
  const size = num(result, "sizeBytes") ?? 0;
  const startByte = num(result, "startByte") ?? 0;
  const endByte = num(result, "endByte") ?? 0;
  const startLine = nullableNum(result, "startLine");
  const endLine = nullableNum(result, "endLine");
  const totalLines = nullableNum(result, "totalLines");
  const where = endByte === size ? "End of file" : `Before byte ${endByte}`;
  let range: string;
  if (startLine !== null && startLine !== undefined && endLine !== null && endLine !== undefined)
    range =
      totalLines === 0
        ? "empty"
        : endLine < startLine
          ? `no lines of ${totalLines ?? "?"}`
          : `${startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`} of ${totalLines ?? "?"}`;
  else
    range = `${endByte > startByte ? `bytes ${startByte}-${endByte - 1}` : "no bytes"} of ${size} (line numbers are not counted past 1 MiB)`;
  const seen = [`size ${bytesPhrase(size)}`];
  const etag = str(result, "etag");
  if (etag !== undefined) seen.push(`ETag ${etag}`);
  const modified = str(result, "lastModified");
  if (modified !== undefined) seen.push(`modified ${modified}`);
  const lines = [`Path: ${path}`, `${where}: ${range}`, `Read at: ${seen.join(", ")}`, ...contentMd5Line(result)];
  const previous = isObj(result.previous) ? result.previous : undefined;
  if (previous !== undefined) {
    const beforeByte = num(previous, "beforeByte");
    const offset = num(previous, "offset");
    const limit = num(previous, "limit");
    if (beforeByte !== undefined)
      lines.push(
        `Earlier lines: from "end" with beforeByte ${beforeByte}${result.cutLine === true ? ` (the first line starts before byte ${beforeByte})` : ""}`,
      );
    else if (offset !== undefined && limit !== undefined) lines.push(`Earlier lines: offset ${offset} limit ${limit}`);
  }
  lines.push("Content:", str(result, "content") ?? "");
  return lines.join("\n");
}

function formatLineRange(startLine: number, endLine: number, totalLines: number | null | undefined): string {
  const range =
    endLine < startLine
      ? `Line ${startLine} (past end)`
      : startLine === endLine
        ? `Line ${startLine}`
        : `Lines ${startLine}-${endLine}`;
  if (totalLines === null || totalLines === undefined) return range;
  if (endLine < startLine && startLine > totalLines) return `${range} of ${totalLines}`;
  return `${range} of ${totalLines}`;
}

function fileContinuationLines(result: Result): string[] {
  const nextOffset = num(result, "nextOffset");
  const nextLineCharOffset = num(result, "nextLineCharOffset");
  const cutLine = num(result, "cutLine");
  if (nextOffset !== undefined && nextLineCharOffset !== undefined && cutLine !== undefined)
    return [`Continue with offset ${nextOffset} and lineCharOffset ${nextLineCharOffset} (line ${cutLine} was cut)`];
  if (nextOffset !== undefined) return [`Continue with offset ${nextOffset}`];
  return ["More content follows."];
}

function renderBase64File(result: Result): string {
  const lines: string[] = [];
  const path = str(result, "path") ?? "";
  lines.push(`Path: ${path}`);
  const content = str(result, "content") ?? "";
  const chunkBytes = decodedBase64Bytes(content);
  const offset = num(result, "offsetBytes") ?? 0;
  const size = num(result, "sizeBytes") ?? chunkBytes;
  if (size === 0) lines.push("Base64: 0 bytes");
  else if (chunkBytes === 0) lines.push(`Base64: no bytes in this chunk of ${bytesPhrase(size)}`);
  else if (offset === 0 && chunkBytes === size) lines.push(`Base64: ${bytesPhrase(size)}`);
  else lines.push(`Base64: bytes ${offset}-${offset + chunkBytes - 1} of ${size}`);
  const etag = str(result, "etag");
  if (etag !== null && etag !== undefined) lines.push(`ETag: ${etag}`);
  lines.push(...contentMd5Line(result));
  const modified = str(result, "lastModified");
  if (modified !== null && modified !== undefined) lines.push(`Modified: ${modified}`);
  const token = str(result, "continuationToken");
  if (result.truncated === true) {
    if (token !== undefined) lines.push(renderContinuationToken(token));
    else lines.push("More chunks follow.");
  }
  lines.push("Content:");
  lines.push(content);
  return lines.join("\n");
}

function renderWrittenFile(result: Result): string {
  const path = str(result, "path") ?? "";
  const size = num(result, "sizeBytes") ?? 0;
  const mode = num(result, "mode");
  const lines = [`Wrote ${bytesPhrase(size)} to ${path}${mode === undefined ? "" : `; ${formatMode(mode)}`}`];
  const etag = str(result, "etag");
  if (etag !== null && etag !== undefined) lines.push(`ETag: ${etag}`);
  lines.push(...contentMd5Line(result));
  return lines.join("\n");
}

function renderEditFile(result: Result): string {
  const path = str(result, "path") ?? "";
  const replacements = num(result, "replacements") ?? 0;
  const changedLines = Array.isArray(result.changedLines) ? result.changedLines : [];
  const ranges = changedLines
    .filter((range): range is [number, number] => Array.isArray(range) && range.length === 2)
    .map(([first, last]) => (first === last ? `${first}` : `${first}-${last}`));
  const replacementText = `${replacements} ${plural(replacements, "replacement", "replacements")}`;
  let changedText = "";
  if (ranges.length > 0) {
    const singleLine =
      ranges.length === 1 && !ranges[0]?.includes("-")
        ? `changed line ${ranges[0]}`
        : `changed lines ${ranges.join(", ")}`;
    changedText = `, ${singleLine}`;
  }
  const lines = [`Edited ${path}: ${replacementText}${changedText}`];
  const bits: string[] = [];
  const size = num(result, "sizeBytes");
  if (size !== undefined) bits.push(bytesPhrase(size));
  const mode = num(result, "mode");
  if (mode !== undefined) bits.push(formatMode(mode));
  const etag = str(result, "etag");
  if (etag !== null && etag !== undefined) bits.push(`ETag: ${etag}`);
  if (bits.length > 0) lines.push(bits.join("; "));
  lines.push(...contentMd5Line(result));
  return lines.join("\n");
}

/**
 * The line naming a file's content MD5, the value expectedEtag takes.
 *
 * @param result - A read or write result
 * @returns `Content MD5: <hex>` when the result carries one, else nothing
 */
function contentMd5Line(result: Result): string[] {
  const md5 = str(result, "contentMd5");
  return md5 === undefined ? [] : [`Content MD5: ${md5}`];
}

function renderStatFile(result: Result): string {
  const path = str(result, "path") ?? "";
  const kind = str(result, "kind") ?? "file";
  const lines: string[] = [];
  if (kind === "directory") {
    const modified = str(result, "lastModified");
    lines.push(`Directory ${path}${modified !== null && modified !== undefined ? `: modified ${modified}` : ""}`);
    return lines.join("\n");
  }
  if (kind === "special") {
    lines.push(
      `Symlink or special file ${path}: the object API cannot read it or where it points; run readlink in exec_command.`,
    );
    const modified = str(result, "lastModified");
    if (modified !== undefined) lines.push(`Modified: ${modified}`);
    return lines.join("\n");
  }
  const size = num(result, "sizeBytes") ?? 0;
  const contentType = str(result, "contentType");
  lines.push(
    `File ${path}: ${bytesPhrase(size)}${contentType !== null && contentType !== undefined ? `, ${contentType}` : ""}`,
  );
  const etag = str(result, "etag");
  if (etag !== null && etag !== undefined) lines.push(`ETag: ${etag}`);
  const modified = str(result, "lastModified");
  if (modified !== null && modified !== undefined) lines.push(`Modified: ${modified}`);
  return lines.join("\n");
}

/** How a deletion result labels paths in each state; deleted ones are listed only beside others. */
const DELETION_STATES: readonly (readonly [state: string, label: string])[] = [
  ["remaining", "Not fully deleted"],
  ["unverified", "Could not be checked"],
  ["absent", "Did not exist"],
  ["found", "Would delete"],
  ["deleted", "Gone"],
];

/**
 * Render a delete_files result: what is gone, then whatever is left, why, and the next call.
 *
 * @param result - Structured deletion result
 * @returns Plain text whose first word says whether the deletion is complete
 */
function renderDeletion(result: Result): string {
  const files = num(result, "files") ?? 0;
  const directories = num(result, "directories") ?? 0;
  const counts = `${files} ${plural(files, "file or link", "files and links")} and ${directories} ${plural(directories, "directory", "directories")}`;
  const complete = result.complete === true;
  const dryRun = result.dryRun === true;
  const stoppedBy = str(result, "stoppedBy");
  const lines: string[] = [];
  if (dryRun) lines.push(`Dry run, nothing deleted: ${complete ? "" : "at least "}${counts} would be deleted`);
  else if (complete) lines.push(`Deleted ${counts}; confirmed by listing`);
  else lines.push(`Incomplete: deleted ${counts}, but not everything`);
  if (stoppedBy === "budget") lines.push("Stopped: the time for one call ran out");
  else if (stoppedBy === "cancelled") lines.push("Stopped: the call was cancelled");
  else if (stoppedBy === "error") lines.push(`Stopped: ${str(result, "stopError") ?? "a request failed"}`);
  const targets = Array.isArray(result.targets) ? result.targets.filter(isObj) : [];
  for (const [state, label] of DELETION_STATES) {
    const paths = targets.filter((target) => target.state === state).map((target) => str(target, "path") ?? "");
    if (paths.length > 0) lines.push(`${label}: ${paths.join(", ")}`);
  }
  const unlisted = (num(result, "targetCount") ?? targets.length) - targets.length;
  if (unlisted > 0) lines.push(`${unlisted} more ${plural(unlisted, "path", "paths")} not shown`);
  const failures = Array.isArray(result.failures) ? result.failures.filter(isObj) : [];
  for (const failure of failures)
    lines.push(
      `Failed ${str(failure, "code") ?? ""} on ${sampled(num(failure, "count") ?? 0, failure.paths)} — ${str(failure, "message") ?? ""}`,
    );
  const remaining = isObj(result.remaining) ? result.remaining : {};
  const left = num(remaining, "count") ?? 0;
  if (left > 0)
    lines.push(`Still there: ${stoppedBy === undefined ? "" : "at least "}${sampled(left, remaining.paths)}`);
  if (remaining.unexplained === true)
    lines.push(
      "Archil accepted some of these deletes, yet the paths remain: a command is still writing there, or a directory holds a file the object API cannot show, such as one whose name is not UTF-8. Look with ls -lab in exec_command, and use rm there.",
    );
  if (!complete) {
    if (dryRun) lines.push("Next: count smaller directories, or delete without dryRun");
    else if (stoppedBy !== undefined)
      lines.push(
        "Next: make the same call again to continue, or for a very large tree run rm -rf in exec_command with checkoutPaths on the directory",
      );
    else if (failures.length > 0) lines.push("Next: clear the cause above, then make the same call again");
  }
  return lines.join("\n");
}

/**
 * A count of paths with the first few named.
 *
 * @param count - How many there are
 * @param paths - The ones to name
 * @returns `3 paths: a, b, c`, marking a shortened list with `first N`
 */
function sampled(count: number, paths: unknown): string {
  const shown = Array.isArray(paths) ? paths.filter((path): path is string => typeof path === "string") : [];
  const total = `${count} ${plural(count, "path", "paths")}`;
  if (shown.length === 0) return total;
  return `${total}${shown.length < count ? ` (first ${shown.length})` : ""}: ${shown.join(", ")}`;
}

function renderFileListing(result: Result): string {
  const path = str(result, "path") ?? "";
  const recursive = result.recursive === true;
  const lines = [`${recursive ? "Recursive" : "Immediate"} listing of ${path}:`];
  const entries = Array.isArray(result.entries) ? result.entries : [];
  if (entries.length === 0) lines.push(LIST_EMPTY_ENTRY);
  else for (const entry of entries) lines.push(renderFileEntryLine(entry));
  const excluded = renderExcludedReport(result.excluded);
  if (excluded !== undefined) lines.push(excluded);
  const token = str(result, "continuationToken");
  if (token !== undefined) lines.push(renderContinuationToken(token));
  return lines.join("\n");
}

function renderGlob(result: Result): string {
  const pattern = str(result, "pattern") ?? "";
  const directory = str(result, "directory") ?? "";
  const scanned = num(result, "scannedEntries") ?? 0;
  const reached = result.scanLimitReached === true;
  const lines = [
    `Search: ${pattern} in ${directory}`,
    `Scanned: ${scanned} ${plural(scanned, "entry", "entries")}, limit was ${reached ? "reached" : "not reached"}`,
  ];
  const excluded = renderExcludedReport(result.excluded);
  if (excluded !== undefined) lines.push(excluded);
  const paths = Array.isArray(result.paths)
    ? result.paths.filter((entry): entry is string => typeof entry === "string")
    : [];
  const special = new Set(
    Array.isArray(result.special) ? result.special.filter((entry): entry is string => typeof entry === "string") : [],
  );
  if (paths.length === 0) lines.push(GLOB_EMPTY_PATHS);
  else {
    lines.push(GLOB_PATHS_HEADER);
    for (const path of paths) lines.push(special.has(path) ? `${path}${GLOB_SPECIAL_SUFFIX}` : path);
  }
  const token = str(result, "continuationToken");
  if (token !== undefined) lines.push(renderContinuationToken(token));
  return lines.join("\n");
}

/**
 * The line a grep page prints when a file changed since the previous page and was searched again.
 *
 * @param path - Absolute path of the file that was searched again from line 1
 * @returns One line naming the file
 */
export function renderGrepRestart(path: string): string {
  return `Restarted: ${path} changed during the search and was searched again from line 1`;
}

const UNSEARCHED_REASONS: Readonly<Record<string, string>> = Object.freeze({
  longLine: "a line over 1 MiB was not searched; the lines around it were",
  changed: "it changed on every read, so it was not searched",
});

/**
 * Render one line of a grep page's unsearched report.
 *
 * @param file - A file the search could not cover in full
 * @param file.path - The file's absolute path
 * @param file.reason - Why part or all of it was not searched
 * @param file.searchedBytes - For a file that grew, the size it was searched up to
 * @param file.sizeBytes - For a file that grew, the largest size the search saw
 * @returns The line, naming the file and what was left out
 */
export function renderUnsearchedFile(file: {
  path: string;
  reason: string;
  searchedBytes?: number;
  sizeBytes?: number;
}): string {
  if (file.reason === "grew")
    return `- ${file.path}: grew from ${file.searchedBytes ?? 0} to ${file.sizeBytes ?? 0} bytes during the search; it was searched up to byte ${file.searchedBytes ?? 0}, so read what was appended with read_file from "end"`;
  return `- ${file.path}: ${UNSEARCHED_REASONS[file.reason] ?? file.reason}`;
}

const GREP_STOPPED: Readonly<Record<string, string>> = Object.freeze({
  matchLimit: "Stopped: the match limit was reached",
  resultBytes: "Stopped: the result byte limit was reached",
  budget: "Stopped: the time budget ran out",
  bytesLimit: "Stopped: this call read its 64 MiB limit",
});

function renderMatches(result: Result): string {
  const pattern = str(result, "pattern") ?? "";
  const mode = `${result.regex === true ? "regex" : "literal"}${result.ignoreCase === true ? ", ignoring case" : ""}`;
  const files = num(result, "filesScanned") ?? 0;
  const bytes = num(result, "bytesRead") ?? 0;
  const skippedFields = isObj(result.skipped) ? result.skipped : {};
  const skipped = [
    [num(skippedFields, "binary") ?? 0, "binary"],
    [num(skippedFields, "empty") ?? 0, "empty files, symlinks or special files"],
  ] as const;
  const skippedText = skipped
    .filter(([count]) => count > 0)
    .map(([count, label]) => `${count} ${label}`)
    .join(", ");
  const lines = [
    `Search: ${JSON.stringify(pattern)} (${mode}) in ${str(result, "directory") ?? ""}`,
    `Scanned: ${files} ${plural(files, "file", "files")}, ${bytesPhrase(bytes)} read${skippedText === "" ? "" : `; skipped ${skippedText}`}`,
  ];
  const excluded = renderExcludedReport(result.excluded);
  if (excluded !== undefined) lines.push(excluded);
  const restarted = str(result, "restartedFile");
  if (restarted !== undefined) lines.push(renderGrepRestart(restarted));
  const unsearched = isObj(result.unsearched) ? result.unsearched : undefined;
  const unsearchedCount = unsearched === undefined ? 0 : (num(unsearched, "count") ?? 0);
  if (unsearched !== undefined && unsearchedCount > 0) {
    const named = Array.isArray(unsearched.files) ? unsearched.files.filter(isObj) : [];
    const earlier = num(unsearched, "earlier") ?? 0;
    const unlisted = unsearchedCount - named.length - earlier;
    const notes = [
      ...(earlier > 0 ? [`${earlier} named on ${plural(earlier, "an earlier page", "earlier pages")}`] : []),
      ...(unlisted > 0 ? [`${unlisted} not listed`] : []),
    ];
    lines.push(
      `Not searched in full: ${unsearchedCount} ${plural(unsearchedCount, "file", "files")}${notes.length > 0 ? ` (${notes.join(", ")})` : ""}; search ${plural(unsearchedCount, "it", "them")} with grep -n in exec_command, or read the end with read_file from "end"`,
    );
    for (const file of named) {
      const searchedBytes = num(file, "searchedBytes");
      const sizeBytes = num(file, "sizeBytes");
      lines.push(
        renderUnsearchedFile({
          path: str(file, "path") ?? "",
          reason: str(file, "reason") ?? "",
          ...(searchedBytes === undefined || searchedBytes === null ? {} : { searchedBytes }),
          ...(sizeBytes === undefined || sizeBytes === null ? {} : { sizeBytes }),
        }),
      );
    }
  }
  const stoppedBy = str(result, "stoppedBy");
  lines.push(
    stoppedBy !== undefined
      ? (GREP_STOPPED[stoppedBy] ?? `Stopped: ${stoppedBy}`)
      : unsearchedCount > 0
        ? `Search finished, except for the ${plural(unsearchedCount, "file", "files")} not searched in full`
        : "Search complete",
  );
  const matches = Array.isArray(result.matches) ? result.matches.filter(isObj) : [];
  if (matches.length === 0) lines.push(GREP_EMPTY_MATCHES);
  for (const match of matches)
    lines.push(`${str(match, "path") ?? ""}:${num(match, "line") ?? 0}:${str(match, "text") ?? ""}`);
  const token = str(result, "continuationToken");
  if (token !== undefined) lines.push(renderContinuationToken(token));
  return lines.join("\n");
}

function renderUnknown(result: Result): string {
  return Object.entries(result)
    .filter(([key, value]) => key !== "resultKind" && value !== undefined)
    .map(([key, value]) => `${key}: ${typeof value === "string" ? value : inlineValue(value)}`)
    .join("\n");
}

// ── helpers ─────────────────────────────────────────────────────────────────

/**
 * Whether a result is a verbose record. Verbose records always carry the
 * server instance; compact results never do, though they may carry an operationId.
 *
 * @param result - Execution or input result, or a listing entry
 * @returns True for a verbose record
 */
function isVerboseRecord(result: Result): boolean {
  return result.serverInstanceId !== undefined || result.bytesAccepted !== undefined;
}

function isObj(value: unknown): value is Result {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(result: Result, key: string): string | undefined {
  const value = result[key];
  return typeof value === "string" ? value : undefined;
}

function num(result: Result, key: string): number | undefined {
  const value = result[key];
  return typeof value === "number" ? value : undefined;
}

function nullableNum(result: Result, key: string): number | null | undefined {
  const value = result[key];
  if (value === null) return null;
  return typeof value === "number" ? value : undefined;
}

function nullableStr(result: Result, key: string): string | null | undefined {
  const value = result[key];
  if (value === null) return null;
  return typeof value === "string" ? value : undefined;
}

function humanWords(value: string): string {
  if (value.length === 0) return value;
  return value.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").toLowerCase();
}

function bool(result: Result, key: string): boolean | undefined {
  const value = result[key];
  return typeof value === "boolean" ? value : undefined;
}

function plural(count: number, singular: string, pluralForm: string): string {
  return count === 1 ? singular : pluralForm;
}

function bytesPhrase(count: number): string {
  return `${count} ${plural(count, "byte", "bytes")}`;
}

function seconds(value: number): string {
  return `${String(value)}s`;
}

function formatMode(mode: number): string {
  return `mode ${mode} (0${mode.toString(8).padStart(3, "0")})`;
}

function lowerFirst(text: string): string {
  return text.length === 0 ? text : `${text[0]?.toLowerCase() ?? ""}${text.slice(1)}`;
}

function withoutFinalStop(text: string): string {
  return text.replace(/\.$/u, "");
}

function lowerLeadingArticle(text: string): string {
  return text.replace(/^(The|A|An) /u, (article) => article.toLowerCase());
}

function decodedBase64Bytes(content: string): number {
  if (content.length === 0) return 0;
  const padding = content.endsWith("==") ? 2 : content.endsWith("=") ? 1 : 0;
  return Math.max(0, (content.length / 4) * 3 - padding);
}

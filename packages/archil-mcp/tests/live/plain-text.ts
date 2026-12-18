/**
 * Parses the server's plain-text tool results back into the fields the live
 * suites assert on, so the live gates exercise the model-visible text surface.
 *
 * @summary Inverse parser for live-test assertions over plain-text results
 */

export type Result = Record<string, unknown> & { isError: boolean };

/** Minimal MCP response shape needed to read plain-text content and isError. */
export interface ToolResponse {
  content?: unknown;
  isError?: unknown;
}

/**
 * Expand the text blocks of an MCP response into one string.
 *
 * @param response - MCP tool-call response holding content blocks
 * @returns Joined text content
 */
export function responseText(response: ToolResponse): string {
  const content = response.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((item): item is { type?: unknown; text?: unknown } => typeof item === "object" && item !== null)
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => String(item.text))
    .join("");
}

/**
 * Turn one tools/call response into a parsed live-test result.
 *
 * @param name - Tool name that produced the response
 * @param response - MCP response carrying content blocks and isError
 * @returns Parsed plain-text result with isError
 */
export function parseToolResponse(name: string, response: ToolResponse): Result {
  return parseToolText(name, responseText(response), response.isError === true);
}

/**
 * Whether an execution result is the verbose form, judged only from the labeled
 * lines before its output section, so command output that prints `Status:` or
 * `Record:` lines cannot make a compact result look verbose.
 *
 * @param text - Plain-text execution result
 * @returns True when the header carries both a `Status:` and a `Record:` line
 */
function isVerboseExecution(text: string): boolean {
  const outputAt = text.indexOf("\nOutput:");
  const header = (outputAt === -1 ? text : text.slice(0, outputAt)).split("\n");
  return header.some((line) => line.startsWith("Status: ")) && header.some((line) => line.startsWith("Record: "));
}

/**
 * Parse the plain-text result of a tool back into live-test fields.
 *
 * @param name - Tool whose text result is being parsed
 * @param text - Model-visible plain text returned by the tool
 * @param isError - Whether the MCP result marked the call as failed
 * @returns Result object for live assertions
 */
export function parseToolText(name: string, text: string, isError: boolean): Result {
  if (isError || text.startsWith("Error ")) return parseErrorText(text);
  if (name === "exec_command" || name === "read_process" || name === "write_stdin" || name === "terminate_process")
    return isVerboseExecution(text) ? parseVerboseExecution(name, text) : parseCompactExecution(name, text);
  if (name === "list_files") return parseFileListing(text);
  if (name === "glob") return parseGlobResult(text);
  if (name === "list_processes") return parseListing(text);
  return parseFileResult(name, text);
}

/**
 * Parse an error result's code, message and recovery.
 *
 * @param text - Plain-text error result
 * @returns Error result with nested error object
 */
function parseErrorText(text: string): Result {
  const lines = text.split("\n");
  const first = lines[0] ?? "";
  const match = /^Error ([A-Z_][A-Z0-9_]*): (.*)$/u.exec(first);
  const code = match?.[1] ?? "OUTCOME_UNKNOWN";
  const message = match?.[2] ?? first;
  const recoveryLine = lines.find((line) => line.startsWith("Recovery: "));
  const recovery = recoveryLine === undefined ? "" : recoveryLine.slice("Recovery: ".length);
  return { resultKind: "error", error: { code, message, recovery }, isError: true };
}

/**
 * Parse a verbose execution or input result.
 *
 * @param name - Tool name
 * @param text - Rendered verbatim result text
 * @returns Parsed verbose result
 */
function parseVerboseExecution(name: string, text: string): Result {
  const result: Result = {
    resultKind: name === "write_stdin" ? "input" : "execution",
    isError: false,
    status: "running",
    exitCode: null,
    timeoutReached: false,
    stopReason: null,
    stopRequested: null,
    replayed: false,
    stdinOpen: false,
    terminal: false,
    outputClosed: false,
    completionConfirmed: false,
    observationComplete: false,
    hasMoreOutput: false,
    invalidUtf8Observed: false,
    outputLoss: null,
    output: [],
  };
  const lines = text.split("\n");
  const executionLine = lines.find((line) => line.startsWith("Execution: "));
  if (executionLine !== undefined) {
    const match = /^Execution: (\S+)( \(replayed\))?/u.exec(executionLine);
    if (match?.[1] !== undefined) result.executionId = match[1];
    if (match?.[2] !== undefined) result.replayed = true;
  }
  const inputLine = lines.find((line) => line.startsWith("Input "));
  if (inputLine !== undefined) parseInputLine(inputLine, result);
  for (const line of lines) {
    if (line.startsWith("Record: ")) parseRecordLine(line, result);
    else if (line.startsWith("Status: ")) parseStatusText(line.slice("Status: ".length), result);
    else if (line.startsWith("Exit reason: ")) result.exitReason = line.slice("Exit reason: ".length);
    else if (line.startsWith("Flags: ")) parseFlagsLine(line.slice("Flags: ".length), result);
    else if (line.startsWith("Cleanup ")) result.cleanup = parseStateLine(line.slice("Cleanup ".length));
    else if (line.startsWith("Durability ")) result.durability = parseDurabilityLine(line);
    else if (line.startsWith("Output loss: ")) result.outputLoss = parseOutputLoss(line.slice("Output loss: ".length));
    else if (line.startsWith("Page: ")) parsePageLine(line.slice("Page: ".length), result);
  }
  if (result.resultKind === "input") result.closeStdin ??= false;
  result.hasMoreOutput = typeof result.unreadBytes === "number" && result.unreadBytes > 0;
  const outputMarker = "\nOutput:\n";
  const outputIndex = text.indexOf(outputMarker);
  result.output = outputIndex === -1 ? [] : parseVerboseEvents(text.slice(outputIndex + outputMarker.length));
  return result;
}

/**
 * Parse the verbose Record line into operation and server IDs.
 *
 * @param line - Record line from a verbose result
 * @param result - Result being populated
 */
function parseRecordLine(line: string, result: Result): void {
  for (const part of line.slice("Record: ".length).split("; ")) {
    if (part.startsWith("operation ")) result.operationId = part.slice("operation ".length);
    else if (part.startsWith("server ")) result.serverInstanceId = part.slice("server ".length);
  }
}

/**
 * Parse the verbose Flags line into boolean fields.
 *
 * @param line - Flags line body
 * @param result - Result being populated
 */
function parseFlagsLine(line: string, result: Result): void {
  for (const part of line.split("; ")) {
    if (part === "terminal output") result.terminal = true;
    else if (part === "output closed") result.outputClosed = true;
    else if (part === "completion confirmed") result.completionConfirmed = true;
    else if (part === "invalid UTF-8 observed") result.invalidUtf8Observed = true;
  }
}

/**
 * Parse a Cleanup or Durability line into status and detail.
 *
 * @param line - Line after the label
 * @returns Status in schema form and detail text
 */
function parseStateLine(line: string): { status: string; detail: string } {
  const separator = line.indexOf(": ");
  const words = separator === -1 ? line : line.slice(0, separator);
  const detail = separator === -1 ? "" : line.slice(separator + 2);
  const map: Record<string, string> = {
    "not required": "notRequired",
    "not requested": "notRequested",
    "in progress": "inProgress",
    confirmed: "confirmed",
    unverified: "unverified",
    failed: "failed",
    pending: "pending",
    "not applicable": "notApplicable",
  };
  return { status: map[words] ?? words, detail };
}

/**
 * Parse a Durability line, leaving out the action a result appends after ` — `.
 *
 * @param line - The whole Durability line
 * @returns Status in schema form and detail text
 */
function parseDurabilityLine(line: string): { status: string; detail: string } {
  const state = parseStateLine(line.slice("Durability ".length));
  const action = state.detail.lastIndexOf(" — ");
  return action === -1 ? state : { status: state.status, detail: state.detail.slice(0, action) };
}

/**
 * Parse an Output loss line.
 *
 * @param line - Line after the label
 * @returns Output loss object
 */
function parseOutputLoss(line: string): Record<string, unknown> {
  const match = /^(~?)(\d+) bytes dropped \((.+)\)$/u.exec(line);
  if (match === null) return { reason: line, droppedBytes: 0, exact: true };
  const reasonWords: Record<string, string> = {
    "transcript limit": "transcriptLimit",
    "global limit": "globalLimit",
    "spool write failed": "spoolWriteFailed",
    reclaimed: "reclaimed",
  };
  return {
    reason: reasonWords[match[3] ?? ""] ?? match[3],
    droppedBytes: Number(match[2]),
    exact: match[1] !== "~",
  };
}

/**
 * Parse the verbose Page line into cursor and byte-count fields.
 *
 * @param line - Page line body
 * @param result - Result being populated
 */
function parsePageLine(line: string, result: Result): void {
  for (const part of line.split("; ")) {
    let match = /^total (\d+) bytes?$/u.exec(part);
    if (match) result.totalOutputBytes = Number(match[1]);
    match = /^page (\d+) bytes?$/u.exec(part);
    if (match) result.outputBytes = Number(match[1]);
    match = /^read from (.+)$/u.exec(part);
    if (match) result.readFromCursor = match[1];
    match = /^next (.+)$/u.exec(part);
    if (match) result.nextCursor = match[1];
    match = /^earliest (.+)$/u.exec(part);
    if (match) result.earliestCursor = match[1];
    match = /^latest (.+)$/u.exec(part);
    if (match) result.latestCursor = match[1];
    match = /^skipped (\d+) bytes?$/u.exec(part);
    if (match) result.skippedBytes = Number(match[1]);
    match = /^unread (\d+) bytes?$/u.exec(part);
    if (match) result.unreadBytes = Number(match[1]);
    match = /^wait up to (\d+)s$/u.exec(part);
    if (match) result.effectiveWaitSeconds = Number(match[1]);
    if (part === "observation complete") result.observationComplete = true;
  }
}

/**
 * Parse verbose output event blocks with exact event byte lengths.
 *
 * @param body - Text after the Output header newline
 * @returns Output events with exact data strings
 */
function parseVerboseEvents(body: string): Record<string, unknown>[] {
  const buffer = Buffer.from(body, "utf8");
  const events: Record<string, unknown>[] = [];
  let position = 0;
  while (position < buffer.length) {
    if (buffer[position] === 0x0a) position++;
    const newline = buffer.indexOf(0x0a, position);
    if (newline === -1) break;
    const header = buffer.subarray(position, newline).toString("utf8");
    const match = /^event \d+, (stdout|stderr|terminal), sequence (\d+), byte offset (\d+), (\d+) bytes:$/u.exec(
      header,
    );
    if (match === null) break;
    const byteCount = Number(match[4]);
    const dataStart = newline + 1;
    const data = buffer.subarray(dataStart, dataStart + byteCount).toString("utf8");
    events.push({
      stream: match[1],
      sequence: Number(match[2]),
      offset: Number(match[3]),
      data,
    });
    position = dataStart + byteCount;
  }
  return events;
}

/**
 * Parse the Input line of a verbose write result.
 *
 * @param line - Rendered Input line from a verbose write result
 * @param result - Result being populated
 */
function parseInputLine(line: string, result: Result): void {
  const match = /^Input (\S+)( \(replayed\))? (delivery indeterminate|handed off|queued|failed)(.*)$/u.exec(line);
  if (match === null) return;
  result.resultKind = "input";
  result.writeId = match[1];
  if (match[2] !== undefined) result.replayed = true;
  result.deliveryStatus =
    match[3] === "handed off"
      ? "handedOff"
      : match[3] === "delivery indeterminate"
        ? "indeterminate"
        : (match[3] ?? "handedOff");
  const rest = match[4] ?? "";
  const accepted = /, (\d+) bytes? accepted/u.exec(rest);
  if (accepted) result.bytesAccepted = Number(accepted[1]);
  if (rest.includes("close stdin")) result.closeStdin = true;
}

/**
 * Parse a status phrase and its appended state facts into a result.
 *
 * @param line - Rendered status phrase and its appended facts
 * @param result - Result being populated
 */
function parseStatusText(line: string, result: Result): void {
  const matchers: ((text: string, target: Result) => string | undefined)[] = [
    (text, target) => {
      const match = /^(?:Still starting after|Starting for) ([\d.]+)s/iu.exec(text);
      if (match === null) return undefined;
      target.status = "starting";
      target.exitCode = null;
      target.elapsedSeconds = Number(match[1]);
      if (/^Still starting/iu.test(text)) target.startingForSeconds = Number(match[1]);
      return text.slice(match[0].length);
    },
    (text, target) => {
      const match = /^(?:still )?running for ([\d.]+)s/iu.exec(text);
      if (match === null) return undefined;
      target.status = "running";
      target.exitCode = null;
      target.elapsedSeconds = Number(match[1]);
      return text.slice(match[0].length);
    },
    (text, target) => {
      const match = /^(?:still )?running \(([\d.]+)s elapsed\)/iu.exec(text);
      if (match === null) return undefined;
      target.status = "running";
      target.exitCode = null;
      target.elapsedSeconds = Number(match[1]);
      return text.slice(match[0].length);
    },
    (text, target) => {
      // A reason (such as a named signal) may hold commas but never "; ", which separates the state facts after it.
      const match = /^exited with code (-?\d+) in ([\d.]+)s(?:: (.*?))?(?=; |$)/iu.exec(text);
      if (match === null) return undefined;
      target.status = "exited";
      target.exitCode = Number(match[1]);
      target.elapsedSeconds = Number(match[2]);
      if (match[3] !== undefined) target.exitReason = match[3];
      return text.slice(match[0].length);
    },
    (text, target) => {
      const match = /^exited after ([\d.]+)s/iu.exec(text);
      if (match === null) return undefined;
      target.status = "exited";
      target.exitCode = null;
      target.elapsedSeconds = Number(match[1]);
      return text.slice(match[0].length);
    },
    (text, target) => {
      const match = /^ended by signal \(exit code -1\) after ([\d.]+)s(?:: (.*?))?(?=; |$)/iu.exec(text);
      if (match === null) return undefined;
      target.status = "exited";
      target.exitCode = -1;
      target.elapsedSeconds = Number(match[1]);
      if (match[2] !== undefined) target.exitReason = match[2];
      return text.slice(match[0].length);
    },
    (text, target) => {
      const match = /^stopped (on request|on timeout|by server shutdown|unexpectedly) after ([\d.]+)s/iu.exec(text);
      if (match === null) return undefined;
      target.status = "exited";
      target.exitCode = null;
      target.elapsedSeconds = Number(match[2]);
      const reason = match[1]?.toLowerCase();
      if (reason === "on request") {
        target.stopReason = "user";
        target.stopRequested = "user";
      } else if (reason === "on timeout") {
        target.stopReason = "timeout";
        target.timeoutReached = true;
      } else if (reason === "by server shutdown") target.stopReason = "shutdown";
      else target.stopReason = "interrupted";
      return text.slice(match[0].length);
    },
    (text, target) => {
      const match = /^failed to start(?:: (.*))?/iu.exec(text);
      if (match === null) return undefined;
      target.status = "failedToStart";
      target.exitCode = null;
      if (match[1] !== undefined) {
        const detail = match[1].replace(/; the command did not run$/u, "");
        const split = detail.indexOf(" — ");
        target.startError =
          split === -1
            ? { code: detail, message: "" }
            : { code: detail.slice(0, split), message: detail.slice(split + 3) };
      }
      return "";
    },
    (text, target) => {
      const match = /^outcome unknown after ([\d.]+)s(?:: (.*?))?; the command may have run(?: — |$)/iu.exec(text);
      if (match === null) return undefined;
      target.status = "unknown";
      target.exitCode = null;
      target.elapsedSeconds = Number(match[1]);
      if (match[2] !== undefined) target.exitReason = match[2];
      const operation = /list_processes operationId=(\S+)/u.exec(text);
      if (operation?.[1] !== undefined) target.operationId = operation[1];
      return "";
    },
  ];
  let rest: string | undefined;
  for (const matcher of matchers) {
    rest = matcher(line, result);
    if (rest !== undefined) break;
  }
  if (rest === undefined || rest.length === 0) return;
  for (const part of rest.split(/[;,]\s*/u)) {
    if (part === "") continue;
    if (part === "timeout reached") result.timeoutReached = true;
    else if (part.startsWith("stop requested: ")) result.stopRequested = part.slice("stop requested: ".length);
    else if (part === "stdin open") result.stdinOpen = true;
    else if (part === "stdin closed") result.stdinOpen = false;
    else {
      // Verbose status lines keep the paging counts, the skipped count with its hint on how to read the
      // skipped bytes; compact ones carry them on the Shown: line.
      const skipped = /^(\d+) earlier bytes skipped(?: \(from: "start" reads them\))?$/u.exec(part);
      if (skipped) result.skippedBytes = Number(skipped[1]);
      const unread = /^(\d+) bytes unread$/u.exec(part);
      if (unread) result.unreadBytes = Number(unread[1]);
      const waited = /^waited ([\d.]+)s$/u.exec(part);
      if (waited) result.waitedSeconds = Number(waited[1]);
      const quiet = /^quiet for ([\d.]+)s/u.exec(part);
      if (quiet) {
        result.quietSeconds = Number(quiet[1]);
        result.outputSeen = true;
      }
      if (part.startsWith("no output yet")) result.outputSeen = false;
    }
  }
}

/**
 * Parse the handle line of a compact result: the execution ID, label, replay,
 * and the cursor of the next call or the final marker.
 *
 * @param line - First line of a compact execution or input result
 * @param result - Result being populated
 * @returns True when the line is a handle line
 */
function parseHandleLine(line: string, result: Result): boolean {
  const match = /^Execution (\S+)( \(label: (.*?)\))?( \(replayed\))? is the handle for this run; (.*)$/u.exec(line);
  if (match === null) return false;
  result.executionId = match[1];
  if (match[3] !== undefined) result.label = match[3];
  if (match[4] !== undefined) result.replayed = true;
  const next = match[5] ?? "";
  result.final = next.startsWith("final result");
  const cursor = /cursor=(\S+)/u.exec(next);
  if (cursor?.[1] !== undefined) result.nextCursor = cursor[1];
  return true;
}

/**
 * Parse the Shown: window line of a compact page into its positions, the
 * counts it states and the exact tail marker it announces.
 *
 * @param line - Shown line body, after the label
 * @param result - Result being populated
 * @returns The tail marker the output section carries, or undefined
 */
function parseWindowLine(line: string, result: Result): string | undefined {
  const range = /^bytes (\d+)–(\d+) of (\d+)/u.exec(line);
  if (range) {
    result.shownFrom = Number(range[1]);
    result.shownTo = Number(range[2]);
    result.outputEnd = Number(range[3]);
  }
  const skipped = /the (\d+) earlier (?:retained )?bytes are not shown/u.exec(line);
  if (skipped) result.skippedBytes = Number(skipped[1]);
  const dropped = /output before byte (\d+) was dropped/u.exec(line);
  result.outputStart = dropped ? Number(dropped[1]) : 0;
  const unread = /; (\d+) bytes after are unread/u.exec(line);
  if (unread) result.unreadBytes = Number(unread[1]);
  const tail = /, then the last \d+ bytes \((\d+)–(\d+)\) after the "(.+?)" marker/u.exec(line);
  if (tail === null) return undefined;
  // With a tail, the bytes after the head are unread too: the cursor continues from the head.
  result.unreadBytes = Number(result.outputEnd) - Number(result.shownTo);
  result.tail = { from: Number(tail[1]), to: Number(tail[2]), output: [] };
  return tail[3];
}

/**
 * Parse a compact execution or input result.
 *
 * @param name - Tool name
 * @param text - Rendered verbatim result text
 * @returns Parsed compact result
 */
function parseCompactExecution(name: string, text: string): Result {
  const lines = text.split("\n");
  const result: Result = { resultKind: name === "write_stdin" ? "input" : "execution", isError: false };
  let index = 0;
  if (parseHandleLine(lines[index] ?? "", result)) index++;
  const nextLine = lines[index];
  if (nextLine?.startsWith("Input ")) {
    parseCompactInputLine(nextLine, result);
    index++;
  } else if (nextLine !== undefined) {
    parseStatusText(nextLine, result);
    index++;
  }
  let output: string | undefined;
  let marker: string | undefined;
  for (; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (line === "Output:") {
      output = lines.slice(index + 1).join("\n");
      break;
    }
    if (line.startsWith("Cleanup ")) result.cleanup = parseStateLine(line.slice("Cleanup ".length));
    else if (line.startsWith("Durability ")) result.durability = parseDurabilityLine(line);
    else if (line.startsWith("Output loss: ")) result.outputLoss = parseOutputLoss(line.slice("Output loss: ".length));
    else if (line.startsWith("Run: ")) parseRunLine(line.slice("Run: ".length), result);
    else if (line.startsWith("Shown: ")) marker = parseWindowLine(line.slice("Shown: ".length), result);
  }
  if (output !== undefined) result.output = [{ stream: "stdout", data: splitTail(output, marker, result) }];
  const unread = result.unreadBytes;
  result.hasMoreOutput = typeof unread === "number" && unread > 0;
  if (result.final === true && result.hasMoreOutput === false) {
    result.observationComplete = true;
    result.outputLoss = result.outputLoss ?? null;
    result.invalidUtf8Observed = false;
  }
  return result;
}

/**
 * Parse the Run line's resources and operationId.
 *
 * @param line - Run line body, after the label
 * @param result - Result being populated
 */
function parseRunLine(line: string, result: Result): void {
  const match = /^(\d+) vCPU, (\d+) MiB; operationId (\S+)$/u.exec(line);
  if (match === null) return;
  result.resources = { vcpuCount: Number(match[1]), memSizeMib: Number(match[2]) };
  result.operationId = match[3];
}

/**
 * Split the output section at the tail marker the Shown: line announced, so
 * `output` is the head page the cursor continues from and the tail is kept apart.
 *
 * @param output - Text after the `Output:` line
 * @param marker - The exact marker text, or undefined when no tail is carried
 * @param result - Result whose tail receives the text after the marker
 * @returns The head page's text
 */
function splitTail(output: string, marker: string | undefined, result: Result): string {
  if (marker === undefined) return output;
  const at = output.indexOf(`${marker}\n`);
  if (at === -1) return output;
  // The renderer adds a newline before a marker that would otherwise start mid-line; it is not output.
  const head = output.slice(0, at);
  const tail = result.tail as { output: unknown[] } | undefined;
  if (tail !== undefined) tail.output = [{ stream: "stdout", data: output.slice(at + marker.length + 1) }];
  return marker.includes("; line break added") ? head.slice(0, -1) : head;
}

/**
 * Parse the combined Input line of a compact write result.
 *
 * @param line - Combined Input line
 * @param result - Result being populated
 */
function parseCompactInputLine(line: string, result: Result): void {
  const match =
    /^Input (\S+)( \(replayed\))? (delivery indeterminate|handed off|queued|failed)(?:: (.*?))?; (.*)$/u.exec(line);
  if (match === null) {
    parseInputLine(line, result);
    return;
  }
  result.resultKind = "input";
  result.writeId = match[1];
  if (match[2] !== undefined) result.replayed = true;
  result.deliveryStatus =
    match[3] === "handed off"
      ? "handedOff"
      : match[3] === "delivery indeterminate"
        ? "indeterminate"
        : (match[3] ?? "handedOff");
  if (match[4] !== undefined) result.detail = match[4];
  parseStatusText(match[5] ?? "", result);
}

/**
 * Dispatch a file-tool result by its leading line.
 *
 * @param name - Tool name
 * @param text - Plain-text file result
 * @returns Parsed file result
 */
function parseFileResult(name: string, text: string): Result {
  if (text.startsWith("Wrote ")) return parseWrittenFile(text);
  if (text.startsWith("Edited ")) return parseEditedFile(text);
  if (text.startsWith("File ") || text.startsWith("Directory ") || text.startsWith("Symlink or special file "))
    return parseStat(text);
  if (text.startsWith("Path: ")) return text.includes("\nBase64:") ? parseBase64File(text) : parseTextFile(text);
  if (name === "list_files" || /(?:Immediate|Recursive) listing of /.test(text)) return parseFileListing(text);
  return parseGlobResult(text);
}

/**
 * Parse a read_file text page.
 *
 * @param text - Plain-text read result
 * @returns Parsed text page fields
 */
function parseTextFile(text: string): Result {
  const result: Result = { resultKind: "file", encoding: "utf8", isError: false, sizeBytes: null, totalLines: null };
  const lines = text.split("\n");
  for (const line of lines) {
    if (line.startsWith("Path: ")) {
      result.path = line.slice("Path: ".length);
      continue;
    }
    if (line.startsWith("ETag: ")) {
      result.etag = line.slice("ETag: ".length);
      continue;
    }
    if (line.startsWith("Content MD5: ")) {
      result.contentMd5 = line.slice("Content MD5: ".length);
      continue;
    }
    if (line.startsWith("Modified: ")) {
      result.lastModified = line.slice("Modified: ".length);
      continue;
    }
    if (line.startsWith("Continue with offset ")) {
      const match = /^Continue with offset (\d+)(?: and lineCharOffset (\d+) \(line (\d+) was cut\))?/u.exec(line);
      if (match) {
        result.truncated = true;
        result.nextOffset = Number(match[1]);
        if (match[2] !== undefined) result.nextLineCharOffset = Number(match[2]);
        if (match[3] !== undefined) result.cutLine = Number(match[3]);
      }
      continue;
    }
    if (line === "Content:") break;
    let match = /^Line (\d+)( \(past end\))?(?: of (\d+))?(?:, (\d+) bytes?)?$/u.exec(line);
    if (match) {
      const start = Number(match[1]);
      result.startLine = start;
      result.endLine = match[2] === undefined ? start : start - 1;
      result.totalLines = match[3] === undefined ? null : Number(match[3]);
      result.sizeBytes = match[4] === undefined ? null : Number(match[4]);
      continue;
    }
    match = /^Lines (\d+)-(\d+)(?: of (\d+))?(?:, (\d+) bytes?)?$/u.exec(line);
    if (match) {
      result.startLine = Number(match[1]);
      result.endLine = Number(match[2]);
      result.totalLines = match[3] === undefined ? null : Number(match[3]);
      result.sizeBytes = match[4] === undefined ? null : Number(match[4]);
    }
  }
  result.truncated ??= false;
  const marker = "\nContent:\n";
  const contentIndex = text.indexOf(marker);
  result.content = contentIndex === -1 ? "" : text.slice(contentIndex + marker.length);
  return result;
}

/**
 * Parse a read_file base64 chunk.
 *
 * @param text - Plain-text base64 result
 * @returns Parsed base64 page fields
 */
function parseBase64File(text: string): Result {
  const result: Result = { resultKind: "file", encoding: "base64", isError: false, truncated: false };
  const lines = text.split("\n");
  for (const line of lines) {
    if (line.startsWith("Path: ")) result.path = line.slice("Path: ".length);
    else if (line.startsWith("ETag: ")) result.etag = line.slice("ETag: ".length);
    else if (line.startsWith("Content MD5: ")) result.contentMd5 = line.slice("Content MD5: ".length);
    else if (line.startsWith("Modified: ")) result.lastModified = line.slice("Modified: ".length);
    else if (line.startsWith("Continue with continuationToken ")) {
      result.continuationToken = line.slice("Continue with continuationToken ".length);
      result.truncated = true;
    } else if (line.startsWith("Base64: ")) {
      const range = /^Base64: bytes (\d+)-(\d+) of (\d+)$/u.exec(line);
      if (range) {
        result.offsetBytes = Number(range[1]);
        result.sizeBytes = Number(range[3]);
      } else {
        const size = /^Base64: (\d+) bytes?$/u.exec(line);
        if (size) {
          result.offsetBytes = 0;
          result.sizeBytes = Number(size[1]);
        }
      }
    } else if (line === "Content:") break;
  }
  const marker = "\nContent:\n";
  const contentIndex = text.indexOf(marker);
  result.content = contentIndex === -1 ? "" : text.slice(contentIndex + marker.length);
  return result;
}

/**
 * Parse a write_file result.
 *
 * @param text - Plain-text write result
 * @returns Parsed write fields
 */
function parseWrittenFile(text: string): Result {
  const result: Result = { resultKind: "file", isError: false };
  const first = text.split("\n")[0] ?? "";
  const match = /^Wrote (\d+) bytes? to (.+?)(?:; mode (\d+) \([0-7]+\))?$/u.exec(first);
  if (match) {
    result.sizeBytes = Number(match[1]);
    result.path = match[2];
    if (match[3] !== undefined) result.mode = Number(match[3]);
  }
  const etag = /^ETag: (.+)$/mu.exec(text);
  result.etag = etag?.[1] ?? null;
  const md5 = /^Content MD5: (.+)$/mu.exec(text);
  if (md5 !== null) result.contentMd5 = md5[1];
  return result;
}

/**
 * Parse an edit_file result.
 *
 * @param text - Plain-text edit result
 * @returns Parsed edit fields
 */
function parseEditedFile(text: string): Result {
  const result: Result = { resultKind: "file", isError: false };
  const lines = text.split("\n");
  const first = lines[0] ?? "";
  const match = /^Edited (.+): (\d+) replacements?(?:, changed lines? (.+))?$/u.exec(first);
  if (match) {
    result.path = match[1];
    result.replacements = Number(match[2]);
    result.changedLines = parseChangedLines(match[3]);
  }
  const second = lines[1] ?? "";
  const size = /^(\d+) bytes?/u.exec(second);
  if (size) result.sizeBytes = Number(size[1]);
  const mode = /; mode (\d+) \([0-7]+\)/u.exec(second);
  if (mode) result.mode = Number(mode[1]);
  const etag = /ETag: (.+)$/u.exec(second);
  result.etag = etag?.[1] ?? null;
  const md5 = /^Content MD5: (.+)$/mu.exec(text);
  if (md5 !== null) result.contentMd5 = md5[1];
  return result;
}

/**
 * Parse changed line ranges from an edit result.
 *
 * @param text - Ranges like "1, 4-6"
 * @returns Array of [first, last] ranges
 */
function parseChangedLines(text: string | undefined): [number, number][] {
  if (text === undefined || text.length === 0) return [];
  return text.split(", ").map((part) => {
    const range = /^(\d+)-(\d+)$/u.exec(part);
    if (range) return [Number(range[1]), Number(range[2])];
    const single = Number(part);
    return [single, single];
  });
}

/**
 * Parse a stat_file result.
 *
 * @param text - Plain-text stat result
 * @returns Parsed stat fields
 */
function parseStat(text: string): Result {
  const lines = text.split("\n");
  const first = lines[0] ?? "";
  const result: Result = { resultKind: "file", isError: false };
  const directory = /^Directory (.*?)(?:: modified (.+))?$/u.exec(first);
  if (directory) {
    result.kind = "directory";
    result.path = directory[1];
    result.sizeBytes = null;
    result.etag = null;
    result.lastModified = directory[2] ?? null;
    return result;
  }
  const special = /^Symlink or special file (.+?): the object API cannot read it/u.exec(first);
  if (special) {
    result.kind = "special";
    result.path = special[1];
    result.sizeBytes = null;
  }
  const file = /^File (.+): (\d+) bytes?(?:, (.*))?$/u.exec(first);
  if (file) {
    result.kind = "file";
    result.path = file[1];
    result.sizeBytes = Number(file[2]);
    result.contentType = file[3] ?? null;
  }
  for (const line of lines.slice(1)) {
    if (line.startsWith("ETag: ")) result.etag = line.slice("ETag: ".length);
    else if (line.startsWith("Modified: ")) result.lastModified = line.slice("Modified: ".length);
  }
  result.etag ??= null;
  result.lastModified ??= null;
  return result;
}

/**
 * Parse an Excluded line into count and directory paths.
 *
 * @param line - Excluded line from a listing or glob
 * @returns Excluded report, or undefined for another line
 */
function parseExcludedLine(line: string): Record<string, unknown> | undefined {
  const match = /^Excluded (\d+) (?:directory|directories)(?: \(first \d+\))?(?:: (.*))?$/u.exec(line);
  if (match === null) return undefined;
  const directories = match[2] === undefined ? [] : match[2].split(", ");
  return { count: Number(match[1]), directories };
}

/**
 * Parse a list_files result.
 *
 * @param text - Plain-text listing result
 * @returns Parsed listing fields
 */
function parseFileListing(text: string): Result {
  const result: Result = { resultKind: "files", isError: false, entries: [] };
  const lines = text.split("\n");
  const heading = /^(Immediate|Recursive) listing of (.*):$/u.exec(lines[0] ?? "");
  if (heading) {
    result.recursive = heading[1] === "Recursive";
    result.path = heading[2];
  }
  const entries: Record<string, unknown>[] = [];
  for (const line of lines.slice(1)) {
    if (line === "(empty)") continue;
    if (line.startsWith("- ")) {
      const item = line.slice(2);
      const separator = item.indexOf(" — ");
      const path = separator === -1 ? item : item.slice(0, separator);
      const details = separator === -1 ? "" : item.slice(separator + 3);
      const parts = details.split(", ");
      const kind = parts[0] ?? "file";
      let sizeBytes: number | null = null;
      let lastModified: string | null = null;
      for (const part of parts.slice(1)) {
        const size = /^(\d+) bytes?$/u.exec(part);
        if (size) sizeBytes = Number(size[1]);
        if (part.startsWith("modified ")) lastModified = part.slice("modified ".length);
      }
      entries.push({ path, kind, sizeBytes, lastModified });
    } else if (line.startsWith("Excluded ")) {
      const excluded = parseExcludedLine(line);
      if (excluded !== undefined) result.excluded = excluded;
    } else if (line.startsWith("Continue with continuationToken ")) {
      result.continuationToken = line.slice("Continue with continuationToken ".length);
    }
  }
  result.entries = entries;
  return result;
}

/**
 * Parse a glob result.
 *
 * @param text - Plain-text glob result
 * @returns Parsed glob fields
 */
function parseGlobResult(text: string): Result {
  const result: Result = { resultKind: "files", isError: false, paths: [], scannedEntries: 0, scanLimitReached: false };
  const lines = text.split("\n");
  const paths: string[] = [];
  let readingPaths = false;
  for (const line of lines) {
    if (line.startsWith("Search: ")) {
      const match = /^Search: (.+) in (.+)$/u.exec(line);
      if (match) {
        result.pattern = match[1];
        result.directory = match[2];
      }
    } else if (line.startsWith("Scanned: ")) {
      const match = /^Scanned: (\d+) (?:entry|entries), limit was (not )?reached$/u.exec(line);
      if (match) {
        result.scannedEntries = Number(match[1]);
        result.scanLimitReached = match[2] === undefined;
      }
    } else if (line.startsWith("Excluded ")) {
      const excluded = parseExcludedLine(line);
      if (excluded !== undefined) result.excluded = excluded;
    } else if (line === "Paths: none") {
      readingPaths = false;
    } else if (line === "Paths:") {
      readingPaths = true;
    } else if (line.startsWith("Continue with continuationToken ")) {
      result.continuationToken = line.slice("Continue with continuationToken ".length);
      readingPaths = false;
    } else if (readingPaths && line.length > 0) {
      paths.push(line);
    }
  }
  result.paths = paths;
  return result;
}

/**
 * Parse a list_processes result and its optional server info.
 *
 * @param text - Plain-text listing result
 * @returns Parsed listing fields
 */
function parseListing(text: string): Result {
  const result: Result = { resultKind: "listing", isError: false, executions: [] };
  const lines = text.split("\n");
  for (const line of lines) {
    if (line.startsWith("Workspace root: ")) result.workspaceRoot = line.slice("Workspace root: ".length);
    else if (line.startsWith("Contract: ")) result.contract = line.slice("Contract: ".length);
    else if (line.startsWith("Defaults: ")) result.defaults = parseDefaults(line.slice("Defaults: ".length));
    else if (line.startsWith("Capabilities: "))
      result.capabilities = parseCapabilities(line.slice("Capabilities: ".length));
    else if (line.startsWith("Limits: ")) result.limits = parseLimits(line.slice("Limits: ".length));
    else if (line.startsWith("Continue with continuationToken "))
      result.continuationToken = line.slice("Continue with continuationToken ".length);
    else if (line.startsWith("Operation ")) {
      const match = /^Operation (\S+): (\S+)/u.exec(line);
      if (match) result.operation = { operationId: match[1], status: match[2] };
    }
  }
  return result;
}

/**
 * Parse the Defaults line of server info.
 *
 * @param line - Defaults line body
 * @returns Parsed defaults object
 */
function parseDefaults(line: string): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};
  for (const part of line.split("; ")) {
    if (part.startsWith("cwd ")) defaults.cwd = part.slice("cwd ".length);
    else if (part.startsWith("tools ")) defaults.toolsDir = part.slice("tools ".length);
    else if (part.startsWith("user ")) defaults.user = part.slice("user ".length);
    else if (part.startsWith("image ")) {
      const rest = part.slice("image ".length);
      if (rest.startsWith("baseImage ")) defaults.image = { baseImage: rest.slice("baseImage ".length) };
      else if (rest.startsWith("imageId ")) defaults.image = { imageId: rest.slice("imageId ".length) };
    } else {
      const vcpu = /^(\d+) vCPU$/u.exec(part);
      if (vcpu) defaults.vcpuCount = Number(vcpu[1]);
      const mem = /^(\d+) MiB$/u.exec(part);
      if (mem) defaults.memSizeMib = Number(mem[1]);
      const timeout = /^(\d+)s timeout$/u.exec(part);
      if (timeout) defaults.timeoutSeconds = Number(timeout[1]);
    }
  }
  return defaults;
}

/**
 * Parse the Capabilities line of server info.
 *
 * @param line - Capabilities line body
 * @returns Parsed capabilities object
 */
function parseCapabilities(line: string): Record<string, unknown> {
  const capabilities: Record<string, unknown> = { stdin: false, terminal: { supported: false, cols: 0, rows: 0 } };
  for (const part of line.split("; ")) {
    if (part === "stdin") capabilities.stdin = true;
    const terminal = /^terminal (\d+)x(\d+)$/u.exec(part);
    if (terminal) {
      capabilities.terminal = { supported: true, cols: Number(terminal[1]), rows: Number(terminal[2]) };
    }
  }
  return capabilities;
}

/**
 * Parse the Limits line of server info.
 *
 * @param line - Limits line body
 * @returns Map of numeric limit names to values
 */
function parseLimits(line: string): Record<string, number> {
  const limits: Record<string, number> = {};
  for (const part of line.split(", ")) {
    const match = /^(\w+) (\d+)$/u.exec(part);
    if (match?.[1] !== undefined && match[2] !== undefined) limits[match[1]] = Number(match[2]);
  }
  return limits;
}

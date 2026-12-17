/**
 * Bounded, disk-spooled execution output.
 *
 * Every byte the adapter receives is appended to one per-execution spool file
 * in arrival order. Positions count original transcript bytes across all
 * streams, so a cursor is one integer. Consecutive output on the same stream
 * merges into one event; `sequence` orders events as this server observed
 * them. Reads never consume, never split a UTF-8 character, and never skip a
 * missing range silently: dropped and reclaimed bytes are reported as loss.
 *
 * @summary Per-execution output transcript spooled to disk with byte-exact loss accounting
 */

import { closeSync, ftruncateSync, mkdirSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { cleanTerminalText, MAX_HELD_BACK } from "./terminal.js";

export type OutputStream = "stdout" | "stderr" | "terminal";

export interface OutputEvent {
  sequence: number;
  offset: number;
  stream: OutputStream;
  data: string;
}

export interface OutputLoss {
  reason: "transcriptLimit" | "globalLimit" | "spoolWriteFailed" | "reclaimed";
  droppedBytes: number;
  exact: boolean;
}

export interface TranscriptPage {
  events: OutputEvent[];
  /** Original transcript bytes covered by this page. */
  bytes: number;
  /** Position after the last byte returned. */
  next: number;
}

interface StoredEvent {
  stream: OutputStream;
  offset: number;
  length: number;
}

export class TranscriptSpool {
  private used = 0;
  private reclaimer: (() => boolean) | undefined;

  constructor(
    readonly directory: string,
    private readonly globalLimit: number,
    /** Receives spool I/O failures that do not change transcript contents. */
    readonly reportError: (error: unknown) => void = () => undefined,
  ) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }

  /**
   * Register the callback used when the global quota is full.
   *
   * @param reclaimer - Frees one completed transcript and returns true, or returns false when none can be freed
   */
  setReclaimer(reclaimer: () => boolean): void {
    this.reclaimer = reclaimer;
  }

  create(id: string, perExecutionLimit: number): Transcript {
    return new Transcript(join(this.directory, `${id}.out`), perExecutionLimit, this);
  }

  /**
   * Reserve `bytes` of global quota, reclaiming completed transcripts first.
   *
   * @param bytes - Spool bytes about to be written
   * @returns True when the quota was reserved; false when the limit would be exceeded even after reclaiming
   */
  reserve(bytes: number): boolean {
    while (this.used + bytes > this.globalLimit) {
      if (this.reclaimer?.() !== true) return false;
    }
    this.used += bytes;
    return true;
  }

  release(bytes: number): void {
    this.used = Math.max(0, this.used - bytes);
  }

  get usedBytes(): number {
    return this.used;
  }

  dispose(): void {
    rmSync(this.directory, { recursive: true, force: true });
  }
}

export class Transcript {
  private fd: number | undefined;
  private readonly events: StoredEvent[] = [];
  private stored = 0;
  private earliestPosition = 0;
  private lossRecord: OutputLoss | null = null;
  /** Byte ranges taken out of the middle or end of the output, in the order they were removed. */
  private readonly removals: { position: number; length: number }[] = [];
  private invalidUtf8 = false;
  private closedFlag = false;
  private disposed = false;

  constructor(
    private readonly file: string,
    private readonly limit: number,
    private readonly spool: TranscriptSpool,
  ) {}

  /**
   * Append received bytes; never throws, records loss instead.
   *
   * @param stream - Source stream; consecutive chunks on the same stream merge into one event
   * @param data - Raw bytes in arrival order; dropped when the transcript or global limit is hit, the spool write fails, or the transcript was disposed
   */
  append(stream: OutputStream, data: Uint8Array): void {
    if (data.byteLength === 0) return;
    if (this.disposed) {
      this.recordLoss("reclaimed", data.byteLength);
      return;
    }
    if (this.lossRecord !== null && this.lossRecord.reason !== "reclaimed") {
      this.recordLoss(this.lossRecord.reason, data.byteLength);
      return;
    }
    if (this.stored + data.byteLength > this.limit) {
      this.recordLoss("transcriptLimit", data.byteLength);
      return;
    }
    if (!this.spool.reserve(data.byteLength)) {
      this.recordLoss("globalLimit", data.byteLength);
      return;
    }
    try {
      this.fd ??= openSync(this.file, "w+", 0o600);
      let written = 0;
      while (written < data.byteLength)
        written += writeSync(this.fd, data, written, data.byteLength - written, this.stored + written);
    } catch {
      this.spool.release(data.byteLength);
      this.recordLoss("spoolWriteFailed", data.byteLength);
      return;
    }
    const last = this.events.at(-1);
    if (last !== undefined && last.stream === stream && last.offset + last.length === this.stored)
      last.length += data.byteLength;
    else this.events.push({ stream, offset: this.stored, length: data.byteLength });
    this.stored += data.byteLength;
  }

  /**
   * Remove `bytes` from the end of the transcript when they are its exact
   * suffix. Used to take the bootstrap's internal check-in failure marker out
   * of the command's visible output.
   *
   * @param bytes - Exact trailing bytes to remove
   * @returns True when the transcript ended with `bytes` and they were removed
   */
  stripTrailingBytes(bytes: Uint8Array): boolean {
    if (bytes.byteLength === 0 || this.disposed || bytes.byteLength > this.stored) return false;
    const start = this.stored - bytes.byteLength;
    const actual = this.readBytes(start, bytes.byteLength);
    if (actual.byteLength !== bytes.byteLength || !Buffer.from(actual).equals(Buffer.from(bytes))) return false;
    if (this.fd === undefined) return false;
    try {
      ftruncateSync(this.fd, start);
    } catch (error) {
      this.spool.reportError(error);
      return false;
    }
    this.spool.release(bytes.byteLength);
    this.removals.push({ position: start, length: bytes.byteLength });
    this.stored = start;
    while (this.events.length > 0) {
      const last = this.events.at(-1);
      if (last === undefined) break;
      if (last.offset >= start) {
        this.events.pop();
        continue;
      }
      if (last.offset + last.length > start) last.length = start - last.offset;
      break;
    }
    if (this.earliestPosition > this.stored) this.earliestPosition = this.stored;
    return true;
  }

  /**
   * Remove the last occurrence of `bytes` anywhere in the retained transcript,
   * even when another stream's output arrived after it. Used to take an
   * internal marker out of visible output whose streams were buffered.
   *
   * @param bytes - Exact bytes to remove
   * @returns True when an occurrence was found and removed
   */
  removeLastOccurrence(bytes: Uint8Array): boolean {
    if (bytes.byteLength === 0 || this.disposed || this.fd === undefined || this.stored < bytes.byteLength)
      return false;
    const searchFloor = this.earliestPosition;
    const overlap = Math.max(0, bytes.byteLength - 1);
    let windowEnd = this.stored;
    while (windowEnd > searchFloor) {
      const windowStart = Math.max(searchFloor, windowEnd - 32 * 1024);
      const readEnd = Math.min(this.stored, windowEnd + overlap);
      const chunk = this.readBytes(windowStart, readEnd - windowStart);
      const index = lastIndexOfBytes(chunk, bytes);
      if (index !== -1) return this.removeRange(windowStart + index, bytes.byteLength);
      if (windowStart === searchFloor) break;
      windowEnd = windowStart;
    }
    return false;
  }

  private removeRange(position: number, length: number): boolean {
    if (this.fd === undefined) return false;
    const removeEnd = position + length;
    if (removeEnd > this.stored) return false;
    const tailLength = this.stored - removeEnd;
    try {
      if (tailLength > 0) {
        const buffer = Buffer.alloc(Math.min(tailLength, 64 * 1024));
        let moved = 0;
        while (moved < tailLength) {
          const count = Math.min(buffer.length, tailLength - moved);
          let read = 0;
          while (read < count) {
            const got = readSync(this.fd, buffer, read, count - read, removeEnd + moved + read);
            if (got === 0) throw new Error("unexpected end of transcript spool");
            read += got;
          }
          let written = 0;
          while (written < read) {
            written += writeSync(this.fd, buffer, written, read - written, position + moved + written);
          }
          moved += read;
        }
      }
      ftruncateSync(this.fd, this.stored - length);
    } catch (error) {
      this.spool.reportError(error);
      return false;
    }
    this.spool.release(length);
    this.removals.push({ position, length });
    this.stored -= length;
    const adjusted: StoredEvent[] = [];
    for (const event of this.events) {
      const oldStart = event.offset;
      const oldEnd = oldStart + event.length;
      let next: StoredEvent | null = null;
      if (oldEnd <= position) next = { ...event };
      else if (oldStart >= removeEnd) next = { ...event, offset: oldStart - length };
      else if (oldStart >= position && oldEnd <= removeEnd) next = null;
      else if (oldStart >= position) next = { ...event, offset: position, length: oldEnd - removeEnd };
      else next = { ...event, length: event.length - (Math.min(oldEnd, removeEnd) - position) };
      if (next === null || next.length <= 0) continue;
      const previous = adjusted.at(-1);
      if (
        previous !== undefined &&
        previous.stream === next.stream &&
        previous.offset + previous.length === next.offset
      )
        previous.length += next.length;
      else adjusted.push(next);
    }
    this.events.length = 0;
    this.events.push(...adjusted);
    if (this.earliestPosition > this.stored) this.earliestPosition = this.stored;
    return true;
  }

  /** No more output can arrive. */
  close(): void {
    this.closedFlag = true;
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  get earliest(): number {
    return this.earliestPosition;
  }

  get latest(): number {
    return this.stored;
  }

  /**
   * The latest position a page can start at without splitting what arrives
   * next: before an incomplete trailing UTF-8 character and, for terminal
   * output, before an incomplete trailing escape sequence.
   *
   * @param terminal - Whether the output comes from a terminal, whose escape sequences a page must not split
   * @returns A position between the earliest retained byte and the end
   */
  latestPageStart(terminal: boolean): number {
    const window = Math.min(this.stored - this.earliestPosition, terminal ? MAX_HELD_BACK * 3 + 3 : 3);
    if (window === 0) return this.stored;
    const from = this.stored - window;
    const bytes = this.readBytes(from, window);
    let end = safeUtf8End(bytes, bytes.byteLength);
    if (terminal) {
      const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, end));
      const held = cleanTerminalText(text, false).heldBack;
      if (held > 0) end -= Buffer.byteLength(text.slice(text.length - held), "utf8");
    }
    return from + end;
  }

  /**
   * How many byte ranges have been removed so far.
   *
   * @returns The count to pass to {@link rebase} later
   */
  get removalCount(): number {
    return this.removals.length;
  }

  /**
   * Translate a position taken when {@link removalCount} was `since` into the
   * same place in the output after any later removals, so bytes that moved
   * down are neither skipped nor shown twice.
   *
   * @param position - Transcript position recorded earlier
   * @param since - The removal count when `position` was recorded
   * @returns The position after the removals made since then
   */
  rebase(position: number, since: number): number {
    let moved = position;
    for (const removal of this.removals.slice(since)) {
      if (moved >= removal.position + removal.length) moved -= removal.length;
      else if (moved > removal.position) moved = removal.position;
    }
    return moved;
  }

  get loss(): OutputLoss | null {
    return this.lossRecord === null ? null : { ...this.lossRecord };
  }

  get invalidUtf8Observed(): boolean {
    return this.invalidUtf8;
  }

  get retainedBytes(): number {
    return this.stored - this.earliestPosition;
  }

  /**
   * Read from `position` up to `maxBytes` original bytes and `maxEvents`
   * events. A trailing partial character is left for a later read while more
   * output can still arrive.
   *
   * @param position - Original transcript byte position to start from; clamped up to the earliest retained byte
   * @param maxBytes - Upper bound on original bytes returned
   * @param maxEvents - Upper bound on events returned
   * @returns Events decoded as UTF-8, the bytes they cover and the position to resume from
   */
  read(position: number, maxBytes: number, maxEvents: number): TranscriptPage {
    const events: OutputEvent[] = [];
    let cursor = Math.max(position, this.earliestPosition);
    let budget = maxBytes;
    let index = this.eventIndex(cursor);
    while (budget > 0 && events.length < maxEvents && index < this.events.length) {
      const event = this.events[index];
      if (event === undefined) break;
      const start = cursor - event.offset;
      const available = event.length - start;
      if (available <= 0) {
        index++;
        continue;
      }
      const take = Math.min(available, budget);
      const bytes = this.readBytes(cursor, take);
      const isTail = index === this.events.length - 1 && take === available;
      const end = take < available || (isTail && !this.closedFlag) ? safeUtf8End(bytes, bytes.byteLength) : take;
      if (end === 0) break;
      const slice = bytes.subarray(0, end);
      events.push({ sequence: index, offset: cursor, stream: event.stream, data: this.decode(slice) });
      cursor += end;
      budget -= end;
      if (end < take) break;
      index++;
    }
    return { events, bytes: cursor - Math.max(position, this.earliestPosition), next: cursor };
  }

  /**
   * Where a read of the last `maxBytes` retained bytes should start: at the
   * first line that begins inside that window, so the page holds whole lines;
   * without one, at the window's first character boundary. All retained output fits when it is no
   * larger than the window, and then the read starts at the earliest byte.
   *
   * @param maxBytes - Size of the window at the end of the retained output
   * @returns Transcript position at which the tail read starts
   */
  tailStart(maxBytes: number): number {
    if (this.stored - this.earliestPosition <= maxBytes) return this.earliestPosition;
    // The byte before the window shows whether the window already begins a line.
    const before = this.stored - maxBytes - 1;
    const bytes = this.readBytes(before, maxBytes + 1);
    const newline = bytes.indexOf(0x0a);
    if (newline !== -1 && newline + 1 < bytes.byteLength) return before + newline + 1;
    let offset = 1;
    while (offset < bytes.byteLength && ((bytes[offset] ?? 0) & 0xc0) === 0x80) offset++;
    return before + offset;
  }

  /**
   * Free the spool bytes; later reads start at the end and report the loss.
   *
   * @param reason - Loss reason recorded for any bytes still retained
   */
  dispose(reason: OutputLoss["reason"] = "reclaimed"): void {
    if (this.disposed) return;
    this.disposed = true;
    const retained = this.stored - this.earliestPosition;
    this.spool.release(retained);
    if (retained > 0) this.recordLoss(reason, retained);
    this.earliestPosition = this.stored;
    this.events.length = 0;
    if (this.fd !== undefined) {
      try {
        closeSync(this.fd);
      } catch (error) {
        this.spool.reportError(error);
      }
      this.fd = undefined;
    }
    rmSync(this.file, { force: true });
  }

  private eventIndex(position: number): number {
    let low = 0;
    let high = this.events.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const event = this.events[middle];
      if (event === undefined) break;
      if (position < event.offset) high = middle - 1;
      else if (position >= event.offset + event.length) low = middle + 1;
      else return middle;
    }
    return low;
  }

  private readBytes(position: number, length: number): Uint8Array {
    const buffer = Buffer.alloc(length);
    if (this.fd === undefined) return buffer.subarray(0, 0);
    let read = 0;
    while (read < length) {
      const count = readSync(this.fd, buffer, read, length - read, position + read);
      if (count === 0) break;
      read += count;
    }
    return buffer.subarray(0, read);
  }

  private decode(bytes: Uint8Array): string {
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      this.invalidUtf8 = true;
      return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    }
  }

  private recordLoss(reason: OutputLoss["reason"], bytes: number): void {
    if (this.lossRecord === null) this.lossRecord = { reason, droppedBytes: bytes, exact: true };
    else this.lossRecord.droppedBytes += bytes;
  }
}

/**
 * The largest end <= `end` that does not cut a UTF-8 sequence in two.
 *
 * @param bytes - Buffer holding UTF-8 data
 * @param end - Proposed exclusive end offset in bytes
 * @returns `end`, or the offset of the incomplete trailing sequence's lead byte when `end` would split it
 */
export function safeUtf8End(bytes: Uint8Array, end: number): number {
  let index = end - 1;
  let continuation = 0;
  while (index >= 0 && continuation < 3 && ((bytes[index] ?? 0) & 0xc0) === 0x80) {
    index--;
    continuation++;
  }
  if (index < 0) return end;
  const lead = bytes[index] ?? 0;
  const needed = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return needed > 1 && index + needed > end ? index : end;
}

/**
 * Find the last occurrence of `needle` in `haystack`.
 *
 * @param haystack - Bytes to search
 * @param needle - Nonempty bytes to find
 * @returns Index of the last exact match, or -1 when absent
 */
function lastIndexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let index = haystack.byteLength - needle.byteLength; index >= 0; index--) {
    for (let offset = 0; offset < needle.byteLength; offset++) {
      if (haystack[index + offset] !== needle[offset]) continue outer;
    }
    return index;
  }
  return -1;
}

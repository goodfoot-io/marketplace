/**
 * Ordered recursive scan of the object keys beneath a prefix that leaves out
 * excluded directory subtrees without listing them.
 *
 * The object API lists keys flat and ignores `start-after`, so a subtree can
 * only be skipped by listing around it. The scan reads flat pages until it
 * meets the first key inside an excluded directory. It then drops that flat
 * listing and resumes with one-level (delimiter) listings of each ancestor
 * between the excluded directory and the scan's own prefix, keeping only
 * entries that sort after the subtree; every directory those listings name is
 * scanned flat again. Keys come out in the service's byte order either way,
 * and an excluded subtree costs a few small listings instead of a full scan.
 *
 * The scan state is plain data, so a continuation token can carry it.
 *
 * @summary Byte-ordered recursive key scan that skips excluded directories with delimiter listings
 */

import type { ObjectClient, OperationBudget } from "./object-client.js";

/** One key the scan has fetched but not yet produced. */
export interface ScanEntry {
  key: string;
  /** Null for a directory named by a one-level listing. */
  sizeBytes: number | null;
  lastModified: string | null;
  /** True for a common prefix from a one-level listing, which the scan descends into. */
  directory: boolean;
}

export interface ScanFrame {
  /** Key prefix this frame lists. */
  prefix: string;
  /** A one-level (delimiter) listing that resumes after a skipped subtree; false for a flat listing. */
  level: boolean;
  /** For a one-level frame: entries at or before this key were already produced or skipped. */
  after: string | null;
  providerToken: string | null;
  exhausted: boolean;
  buffer: ScanEntry[];
}

export interface ScanState {
  /** Pending listings; the last frame is the one being read. */
  frames: ScanFrame[];
}

export interface ScanScope {
  /** Key prefix of the search root, empty or ending in `/`; exclusions are judged relative to it. */
  base: string;
  /** Number of leading directory names below `base` that are never excluded (they were named literally). */
  exemptDepth: number;
  /** Whether a directory name is excluded. */
  excludes: (name: string) => boolean;
}

/**
 * A fresh scan of every key under `prefix`.
 *
 * @param prefix - Key prefix to list; it may end partway through a name
 * @returns State holding one flat frame for `prefix`
 */
export function startScan(prefix: string): ScanState {
  return { frames: [flatFrame(prefix)] };
}

/** Drives one call's share of a scan; the state it mutates may be stored for the next call. */
export class TreeScan {
  /** Absolute key prefixes (ending in `/`) of the subtrees this call left out, in scan order. */
  readonly excluded: string[] = [];

  constructor(
    private readonly objects: ObjectClient,
    private readonly scope: ScanScope,
    readonly state: ScanState,
  ) {}

  /**
   * The next file key without any request: directories are descended into and
   * excluded subtrees are replaced by the listings that skip them.
   *
   * @returns The next entry (a file or a directory marker key), undefined when a fetch is needed first, or null when the scan is complete
   */
  peek(): ScanEntry | null | undefined {
    for (;;) {
      const frame = this.state.frames.at(-1);
      if (frame === undefined) return null;
      const head = frame.buffer[0];
      if (head === undefined) {
        if (!frame.exhausted) return undefined;
        this.state.frames.pop();
        continue;
      }
      const skipped = this.excludedPrefix(head.key);
      if (skipped !== null) {
        this.excluded.push(skipped);
        if (frame.level) frame.buffer.shift();
        else this.skipFrom(skipped);
        continue;
      }
      if (head.directory) {
        frame.buffer.shift();
        this.state.frames.push(flatFrame(head.key));
        continue;
      }
      return head;
    }
  }

  /** Consume the entry `peek` returned. */
  take(): void {
    this.state.frames.at(-1)?.buffer.shift();
  }

  /**
   * Fetch the next page of the current listing.
   *
   * @param budget - Operation budget shared by the call
   * @param maxKeys - Most keys a flat page may return
   * @returns Entries the service returned in this page, before filtering
   */
  async fetch(budget: OperationBudget, maxKeys = 1000): Promise<number> {
    const frame = this.state.frames.at(-1);
    if (frame === undefined || frame.exhausted) return 0;
    const page = await this.objects.list({
      prefix: frame.prefix,
      delimiter: frame.level,
      continuationToken: frame.providerToken,
      maxKeys: frame.level ? 1000 : maxKeys,
      budget,
    });
    frame.providerToken = page.nextContinuationToken;
    frame.exhausted = !page.isTruncated || page.nextContinuationToken === null;
    const entries: ScanEntry[] = page.objects.map((object) => ({
      key: object.key,
      sizeBytes: object.sizeBytes,
      lastModified: object.lastModified,
      directory: false,
    }));
    if (frame.level) {
      for (const prefix of page.commonPrefixes)
        entries.push({ key: prefix, sizeBytes: null, lastModified: null, directory: true });
      entries.sort((left, right) => compareKeys(left.key, right.key));
      const after = frame.after;
      frame.buffer.push(...(after === null ? entries : entries.filter((entry) => compareKeys(entry.key, after) > 0)));
    } else {
      frame.buffer.push(...entries);
    }
    return page.objects.length + page.commonPrefixes.length;
  }

  /**
   * The shallowest excluded directory containing `key`, as a key prefix ending in `/`.
   *
   * @param key - Object key or common prefix beneath the scope's base
   * @returns The excluded directory's key prefix, or null when no enclosing directory is excluded
   */
  private excludedPrefix(key: string): string | null {
    const names = key.slice(this.scope.base.length).split("/");
    // The last part is the entry's own name (empty for a directory marker or prefix), never a directory to test.
    for (let depth = this.scope.exemptDepth; depth < names.length - 1; depth++) {
      if (this.scope.excludes(names[depth] ?? "")) return `${this.scope.base}${names.slice(0, depth + 1).join("/")}/`;
    }
    return null;
  }

  /**
   * Replace the current flat frame, which has just reached `skipped`, with
   * one-level listings that resume after it: one per directory from the
   * skipped subtree's parent up to the frame's own prefix, deepest on top.
   *
   * @param skipped - Key prefix of the excluded directory, beneath the current frame's prefix
   */
  private skipFrom(skipped: string): void {
    const frame = this.state.frames.pop();
    if (frame === undefined) return;
    const levels: { prefix: string; after: string }[] = [];
    let child = skipped;
    let parent = parentPrefix(skipped);
    while (parent.length > frame.prefix.length) {
      levels.push({ prefix: parent, after: child });
      child = parent;
      parent = parentPrefix(parent);
    }
    levels.push({ prefix: frame.prefix, after: child });
    for (const level of levels.reverse())
      this.state.frames.push({
        prefix: level.prefix,
        level: true,
        after: level.after,
        providerToken: null,
        exhausted: false,
        buffer: [],
      });
  }
}

function flatFrame(prefix: string): ScanFrame {
  return { prefix, level: false, after: null, providerToken: null, exhausted: false, buffer: [] };
}

/**
 * The key prefix of the directory containing `prefix`.
 *
 * @param prefix - Directory key prefix ending in `/`
 * @returns Its parent's prefix ending in `/`, or the empty root prefix
 */
function parentPrefix(prefix: string): string {
  const trimmed = prefix.slice(0, -1);
  return trimmed.slice(0, trimmed.lastIndexOf("/") + 1);
}

/**
 * Order keys as the object service does: by their UTF-8 bytes.
 *
 * @param left - First key
 * @param right - Second key
 * @returns Negative, zero or positive as `left` sorts before, with or after `right`
 */
export function compareKeys(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

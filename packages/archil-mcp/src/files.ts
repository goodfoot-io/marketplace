/**
 * The five native file tools: read_file, write_file, list_files, stat_file and
 * glob. None of them launches compute; every request addresses the
 * configured disk's object API through one path policy.
 *
 * Each call runs inside one operation budget shared by all of its native
 * requests. List and glob pages stop at the entry limit or the serialized
 * response-byte bound, whichever comes first, and keep the first omitted entry
 * in bounded continuation state.
 *
 * @summary The five native file tools over the disk's object API with budgeted, paged results
 */

import type { Limits } from "./config.js";
import { DomainError } from "./errors.js";
import { compileGlob } from "./glob.js";
import type { ListedObject, ObjectClient, OperationBudget } from "./object-client.js";
import { absoluteFromKey, isReserved, resolveWorkspacePath, type WorkspacePath } from "./paths.js";
import { ContinuationStore, type TokenCodec } from "./tokens.js";

export interface FileEntry {
  path: string;
  kind: "directory" | "object";
  sizeBytes: number | null;
  etag: string | null;
  lastModified: string | null;
}

interface PageState {
  kind: "list";
  providerToken: string | null;
  /** Entries already fetched from the provider but not yet returned. */
  buffered: FileEntry[];
  /** Whether the provider has more pages after `providerToken`'s predecessor. */
  exhausted: boolean;
}

interface GlobState {
  kind: "glob";
  providerToken: string | null;
  buffered: ListedObject[];
  exhausted: boolean;
}

/** Continuation state bounds for list_files and glob together. */
export const CONTINUATION_LIMITS = Object.freeze({
  maxTokens: 128,
  maxBytes: 64 * 1024 * 1024,
  idleMs: 15 * 60 * 1000,
});

/**
 * Stop paginating once less than this much of the operation budget remains and
 * the page already has progress to return, so a slow provider yields a
 * continuable page instead of discarding completed work.
 */
const PAGE_RESERVE_MS = 5_000;

/** Response bytes reserved for everything in a list or glob page except its entries. */
const ENVELOPE_RESERVE_BYTES = 16 * 1024;

/** Room for transport framing beside the doubled (structured and text) JSON result. */
const FRAMING_BYTES = 4096;

export interface FileToolOptions {
  continuation?: { maxTokens: number; maxBytes: number; idleMs: number };
  now?: () => number;
}

export class FileTools {
  /** One store for both tools, so they share the token, byte and idle bounds. */
  private readonly continuations: ContinuationStore<PageState | GlobState>;
  /** Serialized bytes a page's entries may use; see `pageEntryBudget`. */
  private readonly entryBytes: number;

  constructor(
    private readonly objects: ObjectClient,
    private readonly limits: Limits,
    codec: TokenCodec,
    options: FileToolOptions = {},
  ) {
    this.continuations = new ContinuationStore<PageState | GlobState>(codec, {
      ...(options.continuation ?? CONTINUATION_LIMITS),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    this.entryBytes = pageEntryBudget(limits.outgoingMessageBytes);
  }

  async readFile(input: { path: string; encoding: "utf8" | "base64" }): Promise<Record<string, unknown>> {
    const path = resolveWorkspacePath(input.path);
    if (path.key === "") throw isDirectory(path);
    const budget = this.objects.budget();
    const read = await this.objects.getBounded(path.key, this.limits.fileBytes, budget);
    if (read.kind === "notFound") {
      if ((await this.directoryEvidence(path, budget)) === "directory") throw isDirectory(path);
      throw notFound(path);
    }
    if (read.kind === "tooLarge")
      throw new DomainError(
        "FILE_TOO_LARGE",
        `${path.absolute} exceeds the ${this.limits.fileBytes}-byte read limit${
          read.sizeBytes === null ? "" : ` (${read.sizeBytes} bytes)`
        }. No partial content was returned.`,
      );
    let content: string;
    if (input.encoding === "utf8") {
      try {
        content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read.bytes);
      } catch {
        throw new DomainError("INVALID_ENCODING", `${path.absolute} is not valid UTF-8.`, {
          recovery: "Read it again with encoding base64.",
        });
      }
    } else {
      content = Buffer.from(read.bytes).toString("base64");
    }
    return {
      resultKind: "file",
      path: path.absolute,
      encoding: input.encoding,
      content,
      sizeBytes: read.bytes.byteLength,
      etag: read.metadata.etag,
      lastModified: read.metadata.lastModified,
    };
  }

  async writeFile(input: {
    path: string;
    content: string;
    encoding: "utf8" | "base64";
    mode: number;
  }): Promise<Record<string, unknown>> {
    const path = resolveWorkspacePath(input.path);
    if (path.key === "" || /\/$/u.test(input.path)) throw isDirectory(path);
    if (isReserved(path))
      throw new DomainError("RESERVED_PATH", `${path.absolute} is in the provider's reserved .archil namespace.`);
    const bytes = decodeContent(input.content, input.encoding);
    if (bytes.byteLength > this.limits.fileBytes)
      throw new DomainError(
        "FILE_TOO_LARGE",
        `The decoded content is ${bytes.byteLength} bytes; writes are limited to ${this.limits.fileBytes} bytes.`,
      );
    const { etag } = await this.objects.put(path.key, bytes, input.mode, this.objects.budget());
    return { resultKind: "file", path: path.absolute, sizeBytes: bytes.byteLength, mode: input.mode, etag };
  }

  async statFile(input: { path: string }): Promise<Record<string, unknown>> {
    const path = resolveWorkspacePath(input.path);
    if (path.key === "") return { resultKind: "file", ...directoryEntry(path.absolute, null) };
    const budget = this.objects.budget();
    const metadata = await this.objects.head(path.key, budget);
    if (metadata !== null)
      return {
        resultKind: "file",
        path: path.absolute,
        kind: "object",
        sizeBytes: metadata.sizeBytes,
        etag: metadata.etag,
        contentType: metadata.contentType,
        lastModified: metadata.lastModified,
      };
    const marker = await this.objects.head(`${path.key}/`, budget);
    if (marker !== null) return { resultKind: "file", ...directoryEntry(path.absolute, marker.lastModified) };
    const children = await this.objects.list({ prefix: `${path.key}/`, delimiter: true, maxKeys: 1, budget });
    if (children.objects.length > 0 || children.commonPrefixes.length > 0)
      return { resultKind: "file", ...directoryEntry(path.absolute, null) };
    throw notFound(path);
  }

  async listFiles(input: {
    path: string;
    recursive: boolean;
    limit: number;
    continuationToken?: string;
  }): Promise<Record<string, unknown>> {
    const path = resolveWorkspacePath(input.path);
    const prefix = path.key === "" ? "" : `${path.key}/`;
    const query = JSON.stringify([path.key, input.recursive, input.limit]);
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
    while (entries.length < input.limit) {
      const next = buffered[0];
      if (next !== undefined) {
        const cost = entryBytes(next);
        // Keep the first omitted entry; always return at least one entry per page.
        if (entries.length > 0 && usedBytes + cost > this.entryBytes) break;
        buffered.shift();
        entries.push(next);
        usedBytes += cost;
        continue;
      }
      if (exhausted) break;
      if (entries.length > 0 && budget.remainingMs() < PAGE_RESERVE_MS) break;
      const page = await this.objects.list({
        prefix,
        delimiter: !input.recursive,
        continuationToken: providerToken,
        budget,
      });
      providerToken = page.nextContinuationToken;
      exhausted = !page.isTruncated || page.nextContinuationToken === null;
      for (const object of page.objects) {
        sawAny = true;
        if (object.key === prefix) continue;
        if (object.key.endsWith("/")) {
          if (!input.recursive) buffered.push(directoryEntry(absoluteFromKey(object.key), object.lastModified));
          continue;
        }
        buffered.push(objectEntry(object));
      }
      for (const common of page.commonPrefixes) {
        sawAny = true;
        buffered.push(directoryEntry(absoluteFromKey(common), null));
      }
    }
    if (!sawAny && path.key !== "") await this.requireDirectory(path, budget);
    const more = buffered.length > 0 || !exhausted;
    return {
      resultKind: "files",
      path: path.absolute,
      recursive: input.recursive,
      entries,
      continuationToken: more
        ? this.continuations.issue("list_files", query, { kind: "list", providerToken, buffered, exhausted })
        : null,
    };
  }

  async glob(input: {
    pattern: string;
    directory: string;
    limit: number;
    continuationToken?: string;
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
    const compiled = compileGlob(pattern, {
      patternBytes: this.limits.globPatternBytes,
      alternatives: this.limits.globAlternatives,
    });
    const base = directory.key === "" ? "" : `${directory.key}/`;
    const prefix = `${base}${compiled.literalPrefix}`;
    const query = JSON.stringify([directory.key, compiled.pattern, input.limit]);
    const resumed =
      input.continuationToken === undefined ? undefined : this.resume("glob", "glob", query, input.continuationToken);
    const budget = this.objects.budget();
    // The search root must exist as a directory; a resumed query already checked it.
    if (resumed === undefined && directory.key !== "") await this.requireDirectory(directory, budget);

    const paths: string[] = [];
    const buffered = [...(resumed?.buffered ?? [])];
    let providerToken = resumed?.providerToken ?? null;
    let exhausted = resumed?.exhausted ?? false;
    let scanned = 0;
    let scanLimitReached = false;
    let usedBytes = 0;
    while (paths.length < input.limit) {
      const object = buffered[0];
      if (object === undefined) {
        if (exhausted) break;
        if (scanned >= this.limits.globScanEntries) {
          scanLimitReached = true;
          break;
        }
        if (scanned > 0 && budget.remainingMs() < PAGE_RESERVE_MS) break;
        const page = await this.objects.list({
          prefix,
          delimiter: false,
          continuationToken: providerToken,
          maxKeys: Math.min(1000, this.limits.globScanEntries - scanned),
          budget,
        });
        providerToken = page.nextContinuationToken;
        exhausted = !page.isTruncated || page.nextContinuationToken === null;
        buffered.push(...page.objects);
        continue;
      }
      if (scanned >= this.limits.globScanEntries) {
        scanLimitReached = true;
        break;
      }
      const match = !object.key.endsWith("/") && compiled.matches(object.key.slice(base.length));
      if (match) {
        const matched = absoluteFromKey(object.key);
        const cost = Buffer.byteLength(JSON.stringify(matched), "utf8") + 1;
        // Keep the first omitted match unscanned; always return at least one match per page.
        if (paths.length > 0 && usedBytes + cost > this.entryBytes) break;
        paths.push(matched);
        usedBytes += cost;
      }
      buffered.shift();
      scanned++;
    }
    const more = buffered.length > 0 || !exhausted;
    return {
      resultKind: "files",
      directory: directory.absolute,
      pattern: input.pattern,
      paths,
      scannedEntries: scanned,
      scanLimitReached,
      continuationToken: more
        ? this.continuations.issue("glob", query, { kind: "glob", providerToken, buffered, exhausted })
        : null,
    };
  }

  private resume<K extends (PageState | GlobState)["kind"]>(
    kind: K,
    tool: string,
    query: string,
    token: string,
  ): Extract<PageState | GlobState, { kind: K }> {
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
   * @throws {DomainError} NOT_DIRECTORY when the path is an object, NOT_FOUND when nothing exists there
   */
  private async requireDirectory(path: WorkspacePath, budget: OperationBudget): Promise<void> {
    const evidence = await this.directoryEvidence(path, budget);
    if (evidence === "object")
      throw new DomainError("NOT_DIRECTORY", `${path.absolute} is a file, not a directory.`, {
        recovery: "Use stat_file or read_file for a file, or list its parent directory.",
      });
    if (evidence === "absent") throw notFound(path);
  }

  /**
   * What the native API positively shows at `path`. Provider failures propagate rather than read as absence.
   *
   * @param path - Validated workspace path to probe
   * @param budget - Operation budget shared by the head and list requests made here
   * @returns "directory" for a marker or any child key, "object" for an exact key, otherwise "absent"
   */
  private async directoryEvidence(
    path: WorkspacePath,
    budget: OperationBudget,
  ): Promise<"directory" | "object" | "absent"> {
    if ((await this.objects.head(`${path.key}/`, budget)) !== null) return "directory";
    const children = await this.objects.list({ prefix: `${path.key}/`, delimiter: true, maxKeys: 1, budget });
    if (children.objects.length > 0 || children.commonPrefixes.length > 0) return "directory";
    if ((await this.objects.head(path.key, budget)) !== null) return "object";
    return "absent";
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

function isKind<K extends (PageState | GlobState)["kind"]>(
  state: PageState | GlobState,
  kind: K,
): state is Extract<PageState | GlobState, { kind: K }> {
  return state.kind === kind;
}

/**
 * Serialized bytes one listing entry adds to a page, including its separator.
 *
 * @param entry - Entry as it will be serialized into the response
 * @returns UTF-8 length of the entry's JSON plus one byte for the separator
 */
function entryBytes(entry: FileEntry): number {
  return Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
}

/**
 * Serialized bytes available to a page's entries. The server sends each result
 * as both structured content and text, so the JSON appears twice beside the
 * transport framing; the envelope reserve covers the path, pattern and token.
 *
 * @param outgoingMessageBytes - Bound on a whole outgoing message in bytes
 * @returns Bytes available to entries, never negative
 */
export function pageEntryBudget(outgoingMessageBytes: number): number {
  return Math.max(0, Math.floor((outgoingMessageBytes - FRAMING_BYTES) / 2) - ENVELOPE_RESERVE_BYTES);
}

function objectEntry(object: ListedObject): FileEntry {
  return {
    path: absoluteFromKey(object.key),
    kind: "object",
    sizeBytes: object.sizeBytes,
    etag: object.etag,
    lastModified: object.lastModified,
  };
}

function directoryEntry(path: string, lastModified: string | null): FileEntry {
  return { path, kind: "directory", sizeBytes: null, etag: null, lastModified };
}

function isDirectory(path: WorkspacePath): DomainError {
  return new DomainError("IS_DIRECTORY", `${path.absolute} is a directory.`);
}

function notFound(path: WorkspacePath): DomainError {
  return new DomainError("NOT_FOUND", `${path.absolute} does not exist.`);
}

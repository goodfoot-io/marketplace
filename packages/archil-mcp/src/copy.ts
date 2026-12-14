/**
 * `archil-mcp cp`: copy files and directories between the local machine and
 * the disk through the object API (no execution environment).
 *
 * Operands follow cp: an existing directory (or a DEST ending in "/")
 * receives each SOURCE under its own name, a "." source or the disk root
 * copies contents. Every file is replaced in one step: uploads become visible
 * on completion, downloads land in a hidden temporary file that is renamed
 * into place. Requests that fail transiently are retried; a retried upload
 * sends the same bytes again, and a retried download resumes from the bytes
 * it already has while the object's ETag is unchanged.
 *
 * @summary Object-API file and directory copy between the local machine and the disk
 */

import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { link, lstat, mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { ConfigError, type CopyOptions, DEFAULT_LIMITS } from "./config.js";
import { DomainError, errorMessage, sanitize } from "./errors.js";
import { type CompiledGlob, compileGlob } from "./glob.js";
import type { ObjectClient } from "./object-client.js";
import { resolveWorkspacePath } from "./paths.js";

const MIB = 1024 * 1024;
/** Files above this size upload in parts. */
export const MULTIPART_THRESHOLD = 64 * MIB;
/** Smallest part; parts grow for files that would otherwise need more than MAX_PARTS. */
export const PART_BYTES = 16 * MIB;
const MAX_PARTS = 10_000;

/** Upload sizing; production uses the defaults above. */
export interface CopyTuning {
  multipartThreshold: number;
  partBytes: number;
  /** A download that receives nothing from the service for this long is retried. */
  idleMs: number;
}
const IDLE_MS = 60_000;
/** An upload request gets this long plus PER_MIB_MS for each MiB it carries. */
const REQUEST_BASE_MS = 60_000;
const PER_MIB_MS = 2_000;
const ATTEMPTS = 4;
const READ_CHUNK = 256 * 1024;

export type Operand =
  | { kind: "local"; written: string; path: string; trailingSlash: boolean; name: string | null }
  | { kind: "remote"; written: string; key: string; trailingSlash: boolean; name: string | null }
  | { kind: "stdio"; written: "-" };

/** How a parsed command line copies: every SOURCE on one side, DEST on the other. */
export type CopyPlan =
  | { direction: "upload"; sources: Operand[]; dest: Extract<Operand, { kind: "remote" }> }
  | { direction: "download"; sources: Extract<Operand, { kind: "remote" }>[]; dest: Operand };

/** Receives what the copy does, for printing. Subjects are display names such as `archil:dir/a.txt`. */
export interface CopyReporter {
  copied(from: string, to: string, bytes: number): void;
  createdDirectory(to: string): void;
  skipped(subject: string, reason: string): void;
  failed(subject: string, message: string): void;
  /** Dry run: one action that would be taken. */
  planned(line: string): void;
  /** Bytes moved since the last call. */
  progress(bytes: number): void;
  /** Files and bytes the copy will move, once planning finishes. */
  totals(files: number, bytes: number): void;
}

export interface CopyStats {
  files: number;
  directories: number;
  bytes: number;
  skipped: number;
  failed: number;
  interrupted: boolean;
}

export interface CopyIo {
  cwd: string;
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
}

/**
 * Classify operands, failing with ConfigError (exit 2) on anything the command line itself gets wrong.
 *
 * @param operands - Raw command-line operands: one or more SOURCEs followed by the DEST; `-` is standard input or output and `archil:PATH` names a disk path
 * @param options - Parsed copy options; its exclude patterns are validated here so a bad pattern fails before any transfer
 * @param cwd - Directory against which relative local operands are resolved
 * @returns The transfer direction with the classified sources and destination
 * @throws {ConfigError} When there is no SOURCE or DEST, `-` appears more than once or with several sources, both or neither side is on the disk, an exclude pattern is invalid, or `--preserve` is used for a download
 */
export function planCopy(operands: readonly string[], options: CopyOptions, cwd: string): CopyPlan {
  const parsed = operands.map((raw) => parseOperand(raw, cwd));
  const dest = parsed[parsed.length - 1];
  const sources = parsed.slice(0, -1);
  if (dest === undefined || sources.length === 0) throw new ConfigError("give at least one SOURCE and a DEST.");
  const stdio = parsed.filter((operand) => operand.kind === "stdio").length;
  if (stdio > 1) throw new ConfigError('"-" may appear only once.');
  if (stdio === 1 && sources.length > 1) throw new ConfigError('"-" copies a single file; give exactly one SOURCE.');
  for (const pattern of options.excludes) compileExclude(pattern);

  if (dest.kind === "remote") {
    const remoteSource = sources.find((source) => source.kind === "remote");
    if (remoteSource !== undefined)
      throw new ConfigError(
        "both sides are on the disk. Copy within the disk with a command instead, for example: archil-mcp shell --command='cp -r a b'",
      );
    return { direction: "upload", sources, dest };
  }
  const remoteSources: Extract<Operand, { kind: "remote" }>[] = [];
  for (const source of sources) {
    if (source.kind !== "remote")
      throw new ConfigError(
        `one side must be on the disk: write disk paths as archil:PATH (${JSON.stringify(source.written)} and ${JSON.stringify(dest.written)} are both local).`,
      );
    remoteSources.push(source);
  }
  if (options.preserve)
    throw new ConfigError("--preserve applies only to uploads: the object API does not report permissions.");
  return { direction: "download", sources: remoteSources, dest };
}

/**
 * Classify one operand as standard input or output, a disk path or a local path.
 *
 * @param raw - Operand exactly as written on the command line
 * @param cwd - Directory against which a relative local path is resolved
 * @returns The classified operand, keeping the written form for messages
 * @throws {ConfigError} When the operand is empty or names an invalid or reserved `.archil` disk path
 */
export function parseOperand(raw: string, cwd: string): Operand {
  if (raw === "-") return { kind: "stdio", written: "-" };
  if (raw === "") throw new ConfigError("an operand is empty.");
  const trailingSlash = /\/\.?$/u.test(raw);
  if (raw.startsWith("archil:")) {
    const rest = raw.slice("archil:".length);
    let key: string;
    try {
      key = resolveWorkspacePath(rest).key;
    } catch (error) {
      throw new ConfigError(`${JSON.stringify(raw)}: ${errorMessage(error)}`);
    }
    if (key.split("/")[0] === ".archil")
      throw new ConfigError(`${JSON.stringify(raw)} is in the provider's reserved .archil namespace.`);
    const stripped = rest.replace(/\/+$/u, "");
    const contents = key === "" || stripped === "." || stripped.endsWith("/.");
    return {
      kind: "remote",
      written: raw,
      key,
      trailingSlash: trailingSlash || key === "",
      name: contents ? null : (key.split("/").pop() ?? null),
    };
  }
  const path = resolve(cwd, raw);
  const contents = basename(raw.replace(/\/+$/u, "")) === "." || basename(path) === "";
  return { kind: "local", written: raw, path, trailingSlash, name: contents ? null : basename(path) };
}

interface Exclusion {
  glob: CompiledGlob;
  /** No "/" in the pattern: match the entry's name at any depth. */
  byName: boolean;
  /** Pattern ended in "/": match directories only. */
  directoriesOnly: boolean;
}

function compileExclude(pattern: string): Exclusion {
  const directoriesOnly = pattern.endsWith("/");
  const body = pattern.replace(/\/+$/u, "").replace(/^\/+/u, "");
  if (body === "") throw new ConfigError(`--exclude=${pattern} matches nothing.`);
  try {
    const glob = compileGlob(body, {
      patternBytes: DEFAULT_LIMITS.globPatternBytes,
      alternatives: DEFAULT_LIMITS.globAlternatives,
    });
    return { glob, byName: !body.includes("/"), directoriesOnly };
  } catch (error) {
    throw new ConfigError(`--exclude=${pattern}: ${errorMessage(error)}`);
  }
}

class Excluder {
  private readonly rules: Exclusion[];
  constructor(patterns: readonly string[]) {
    this.rules = patterns.map(compileExclude);
  }
  /**
   * Whether `relative` (below the SOURCE) is excluded. Callers prune excluded directories.
   *
   * @param relative - Slash-separated path below the SOURCE, matched by base name for name-only rules
   * @param isDirectory - Whether the entry is a directory, since rules ending in a slash match only directories
   * @returns True when any exclude rule matches the entry
   */
  excludes(relative: string, isDirectory: boolean): boolean {
    const name = relative.slice(relative.lastIndexOf("/") + 1);
    return this.rules.some(
      (rule) => (!rule.directoriesOnly || isDirectory) && rule.glob.matches(rule.byName ? name : relative),
    );
  }
}

type Task =
  | { kind: "remoteDirectory"; key: string; mode: number; display: string }
  | { kind: "localDirectory"; path: string; display: string }
  | { kind: "upload"; path: string; key: string; size: number; mode: number; from: string; to: string }
  | { kind: "uploadStdin"; key: string; to: string }
  | { kind: "download"; key: string; path: string; size: number; from: string; to: string }
  | { kind: "downloadStdout"; key: string; size: number; from: string };

type FileTask = Extract<Task, { kind: "upload" | "uploadStdin" | "download" | "downloadStdout" }>;

/** A per-item failure: reported, counted, and the copy moves on. */
class ItemError extends Error {
  constructor(
    readonly subject: string,
    message: string,
  ) {
    super(message);
  }
}

/** Skips the item with a warning; not a failure. */
class ItemSkipped extends Error {
  constructor(
    readonly subject: string,
    reason: string,
  ) {
    super(reason);
  }
}

class Semaphore {
  private available: number;
  private readonly waiting: (() => void)[] = [];
  constructor(slots: number) {
    this.available = slots;
  }
  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available--;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }
  release(): void {
    const next = this.waiting.shift();
    if (next === undefined) this.available++;
    else next();
  }
  async with<T>(run: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await run();
    } finally {
      this.release();
    }
  }
}

/** Run one copy to completion (or interruption), reporting as it goes. */
export class Copier {
  private readonly stats: CopyStats = {
    files: 0,
    directories: 0,
    bytes: 0,
    skipped: 0,
    failed: 0,
    interrupted: false,
  };
  private readonly excluder: Excluder;
  private readonly requests: Semaphore;
  private readonly tuning: CopyTuning;

  /** Whether standard output has reported an error (its reader went away), shared by every download written to it. */
  private readonly stdoutClosed: { listening: boolean; failed: boolean; wake: (() => void) | null } = {
    listening: false,
    failed: false,
    wake: null,
  };

  constructor(
    private readonly objects: ObjectClient,
    private readonly options: CopyOptions,
    private readonly reporter: CopyReporter,
    private readonly io: CopyIo,
    private readonly signal: AbortSignal,
    tuning: Partial<CopyTuning> = {},
  ) {
    this.tuning = { multipartThreshold: MULTIPART_THRESHOLD, partBytes: PART_BYTES, idleMs: IDLE_MS, ...tuning };
    this.excluder = new Excluder(options.excludes);
    this.requests = new Semaphore(options.parallel);
  }

  async run(plan: CopyPlan): Promise<CopyStats> {
    const tasks: Task[] = [];
    try {
      if (plan.direction === "upload") await this.planUpload(plan.sources, plan.dest, tasks);
      else await this.planDownload(plan.sources, plan.dest, tasks);
    } catch (error) {
      this.record(asItem(plan.dest.kind === "stdio" ? "-" : plan.dest.written, error));
    }
    if (this.signal.aborted) return this.finish();

    const files = tasks.filter(
      (task): task is FileTask => task.kind !== "remoteDirectory" && task.kind !== "localDirectory",
    );
    this.reporter.totals(
      files.length,
      files.reduce((sum, task) => sum + ("size" in task ? task.size : 0), 0),
    );
    const directories = tasks.filter((task) => task.kind === "remoteDirectory" || task.kind === "localDirectory");
    // Directories first, so empty ones and their permissions exist before their files arrive.
    await this.pool(directories, (task) => this.perform(task));
    await this.pool(files, (task) => this.perform(task));
    return this.finish();
  }

  private finish(): CopyStats {
    this.stats.interrupted = this.signal.aborted;
    return { ...this.stats };
  }

  /**
   * Count and report an item-level outcome.
   *
   * @param error - Skipped items count as skipped; failures count as failed unless the run was interrupted, which suppresses them
   */
  private record(error: ItemError | ItemSkipped): void {
    if (error instanceof ItemSkipped) {
      this.stats.skipped++;
      this.reporter.skipped(error.subject, error.message);
      return;
    }
    if (this.signal.aborted) return;
    this.stats.failed++;
    this.reporter.failed(error.subject, error.message);
  }

  private async pool<T extends Task>(items: readonly T[], run: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    const worker = async (): Promise<void> => {
      while (!this.signal.aborted) {
        const index = next++;
        const item = items[index];
        if (item === undefined) return;
        try {
          await run(item);
        } catch (error) {
          this.record(asItem(taskSubject(item), error));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.options.parallel, items.length) }, worker));
  }

  // Planning ---------------------------------------------------------------

  private async planUpload(sources: readonly Operand[], dest: Extract<Operand, { kind: "remote" }>, tasks: Task[]) {
    const destKind = await this.remoteKind(dest.key);
    const intoDirectory = destKind === "directory" || dest.trailingSlash;
    if (destKind === "file" && (dest.trailingSlash || sources.length > 1))
      throw new ItemError(display(dest), "is a file, not a directory.");
    if (!intoDirectory && sources.length > 1)
      throw new ItemError(display(dest), 'is not a directory. End DEST with "/" to create it.');

    for (const source of sources) {
      if (this.signal.aborted) return;
      if (source.kind === "stdio") {
        if (intoDirectory)
          throw new ItemError(display(dest), "is a directory; name the file to create from standard input.");
        tasks.push({ kind: "uploadStdin", key: dest.key, to: display(dest) });
        continue;
      }
      if (source.kind !== "local") continue;
      try {
        await this.planUploadSource(source, dest, destKind, intoDirectory, tasks);
      } catch (error) {
        this.record(asItem(source.written, error));
      }
    }
  }

  private async planUploadSource(
    source: Extract<Operand, { kind: "local" }>,
    dest: Extract<Operand, { kind: "remote" }>,
    destKind: RemoteKind,
    intoDirectory: boolean,
    tasks: Task[],
  ): Promise<void> {
    // A symlink named on the command line is followed, as scp and cp -H do.
    const info = await statOrFail(source.written, () => stat(source.path), "fail");
    const key = intoDirectory ? joinKey(dest.key, source.name ?? "") : dest.key;
    if (info.isFile()) {
      this.checkKey(key);
      tasks.push(this.uploadTask(source.path, key, info, source.written));
      return;
    }
    if (!info.isDirectory()) throw new ItemSkipped(source.written, "is not a regular file or directory.");
    if (!this.options.recursive) throw new ItemError(source.written, "is a directory (use -r to copy it).");
    if (!intoDirectory && destKind === "file")
      throw new ItemError(display(dest), "is a file; a directory cannot replace it.");
    if (key !== "" && (source.name !== null || destKind === "absent")) {
      this.checkKey(key);
      tasks.push({ kind: "remoteDirectory", key, mode: this.uploadMode(info), display: remoteName(key) });
    }
    await this.walkLocal(source.path, source.written, "", key, new Set([identity(info)]), tasks);
  }

  private async walkLocal(
    directory: string,
    shown: string,
    relative: string,
    baseKey: string,
    ancestors: ReadonlySet<string>,
    tasks: Task[],
  ): Promise<void> {
    let entries: string[];
    try {
      entries = (await readdir(directory)).sort();
    } catch (error) {
      this.record(new ItemError(shown, localReason(error)));
      return;
    }
    for (const name of entries) {
      if (this.signal.aborted) return;
      const path = join(directory, name);
      const childRelative = relative === "" ? name : `${relative}/${name}`;
      const childShown = join(shown, name);
      try {
        let info = await lstat(path);
        if (info.isSymbolicLink()) {
          if (!this.options.dereference) throw new ItemSkipped(childShown, "is a symlink (use -L to follow symlinks).");
          info = await statOrFail(childShown, () => stat(path), "skip");
        }
        if (this.excluder.excludes(childRelative, info.isDirectory())) continue;
        const key = joinKey(baseKey, childRelative);
        if (info.isDirectory()) {
          if (ancestors.has(identity(info))) throw new ItemSkipped(childShown, "is a symlink loop.");
          this.checkKey(key);
          tasks.push({ kind: "remoteDirectory", key, mode: this.uploadMode(info), display: remoteName(key) });
          await this.walkLocal(
            path,
            childShown,
            childRelative,
            baseKey,
            new Set([...ancestors, identity(info)]),
            tasks,
          );
        } else if (info.isFile()) {
          this.checkKey(key);
          tasks.push(this.uploadTask(path, key, info, childShown));
        } else {
          throw new ItemSkipped(childShown, "is not a regular file or directory.");
        }
      } catch (error) {
        this.record(asItem(childShown, error));
      }
    }
  }

  private uploadTask(path: string, key: string, info: Stats, shown: string): Task {
    return {
      kind: "upload",
      path,
      key,
      size: info.size,
      mode: this.uploadMode(info),
      from: shown,
      to: remoteName(key),
    };
  }

  private uploadMode(info: Stats): number {
    // Archil accepts permission bits only: no setuid, setgid or sticky.
    return this.options.preserve ? info.mode & 0o777 : info.mode & 0o755;
  }

  private checkKey(key: string): void {
    if (key.split("/")[0] === ".archil")
      throw new ItemError(remoteName(key), "is in the provider's reserved .archil namespace.");
  }

  private async planDownload(sources: readonly Extract<Operand, { kind: "remote" }>[], dest: Operand, tasks: Task[]) {
    if (dest.kind === "stdio") {
      const [source] = sources;
      if (source === undefined) return;
      const kind = await this.remoteKind(source.key);
      if (kind === "absent") throw new ItemError(display(source), "does not exist.");
      if (kind === "directory")
        throw new ItemError(display(source), "is a directory; only a file can go to standard output.");
      const metadata = await this.objects.head(source.key);
      tasks.push({ kind: "downloadStdout", key: source.key, size: metadata?.sizeBytes ?? 0, from: display(source) });
      return;
    }
    if (dest.kind !== "local") return;
    const destKind = await localKind(dest.path);
    const intoDirectory = destKind === "directory" || dest.trailingSlash;
    if (destKind === "file" && (dest.trailingSlash || sources.length > 1))
      throw new ItemError(dest.written, "is a file, not a directory.");
    if (!intoDirectory && sources.length > 1)
      throw new ItemError(dest.written, 'is not a directory. End DEST with "/" to create it.');
    if (intoDirectory && destKind === "absent")
      tasks.push({ kind: "localDirectory", path: dest.path, display: join(dest.written) });

    for (const source of sources) {
      if (this.signal.aborted) return;
      try {
        await this.planDownloadSource(source, dest, destKind, intoDirectory, tasks);
      } catch (error) {
        this.record(asItem(display(source), error));
      }
    }
  }

  private async planDownloadSource(
    source: Extract<Operand, { kind: "remote" }>,
    dest: Extract<Operand, { kind: "local" }>,
    destKind: LocalKind,
    intoDirectory: boolean,
    tasks: Task[],
  ): Promise<void> {
    const kind = await this.remoteKind(source.key);
    if (kind === "absent") throw new ItemError(display(source), "does not exist.");
    const path = intoDirectory && source.name !== null ? join(dest.path, source.name) : dest.path;
    const shown = intoDirectory && source.name !== null ? join(dest.written, source.name) : dest.written;
    if (kind === "file") {
      const metadata = await this.objects.head(source.key);
      tasks.push({
        kind: "download",
        key: source.key,
        path,
        size: metadata?.sizeBytes ?? 0,
        from: display(source),
        to: shown,
      });
      return;
    }
    if (!this.options.recursive) throw new ItemError(display(source), "is a directory (use -r to copy it).");
    if (!intoDirectory && destKind === "file")
      throw new ItemError(dest.written, "is a file; a directory cannot replace it.");
    if (path !== dest.path || destKind === "absent") tasks.push({ kind: "localDirectory", path, display: shown });

    const prefix = source.key === "" ? "" : `${source.key}/`;
    const excludedDirectories: string[] = [];
    let token: string | null = null;
    do {
      if (this.signal.aborted) return;
      const page = await this.objects.list({ prefix, delimiter: false, continuationToken: token });
      token = page.isTruncated ? page.nextContinuationToken : null;
      for (const object of page.objects) {
        const relativeKey = object.key.slice(prefix.length);
        if (relativeKey === "") continue;
        const isDirectory = relativeKey.endsWith("/");
        const relative = relativeKey.replace(/\/+$/u, "");
        const segments = relative.split("/");
        if (source.key === "" && segments[0] === ".archil") continue;
        const subject = remoteName(object.key);
        if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
          this.record(new ItemError(subject, "has a name that cannot be written safely to a local path."));
          continue;
        }
        if (excludedDirectories.some((excluded) => relative.startsWith(`${excluded}/`))) continue;
        if (this.excludedAncestor(segments)) continue;
        if (this.excluder.excludes(relative, isDirectory)) {
          if (isDirectory) excludedDirectories.push(relative);
          continue;
        }
        const local = join(path, ...segments);
        const localShown = join(shown, ...segments);
        if (isDirectory) tasks.push({ kind: "localDirectory", path: local, display: localShown });
        else
          tasks.push({
            kind: "download",
            key: object.key,
            path: local,
            size: object.sizeBytes,
            from: subject,
            to: localShown,
          });
      }
    } while (token !== null);
  }

  /**
   * Implicit parent directories have no marker of their own, so check each ancestor too.
   *
   * @param segments - Path segments of an object key below the SOURCE
   * @returns True when any proper ancestor directory of the final segment is excluded
   */
  private excludedAncestor(segments: readonly string[]): boolean {
    for (let depth = 1; depth < segments.length; depth++)
      if (this.excluder.excludes(segments.slice(0, depth).join("/"), true)) return true;
    return false;
  }

  private async remoteKind(key: string): Promise<RemoteKind> {
    try {
      if (key === "") return "directory";
      if ((await this.objects.head(key)) !== null) return "file";
      if ((await this.objects.head(`${key}/`)) !== null) return "directory";
      const children = await this.objects.list({ prefix: `${key}/`, delimiter: true, maxKeys: 1 });
      return children.objects.length > 0 || children.commonPrefixes.length > 0 ? "directory" : "absent";
    } catch (error) {
      throw new ItemError(remoteName(key), errorMessage(error));
    }
  }

  // Execution --------------------------------------------------------------

  private async perform(task: Task): Promise<void> {
    if (this.options.dryRun) {
      await this.describe(task);
      return;
    }
    switch (task.kind) {
      case "remoteDirectory":
        return await this.createRemoteDirectory(task);
      case "localDirectory":
        return await this.createLocalDirectory(task);
      case "upload":
        return await this.upload(task);
      case "uploadStdin":
        return await this.uploadStdin(task);
      case "download":
        return await this.download(task);
      case "downloadStdout":
        return await this.downloadToStdout(task);
    }
  }

  private async describe(task: Task): Promise<void> {
    if (this.options.noClobber) {
      if ((task.kind === "upload" || task.kind === "uploadStdin") && (await this.remoteKind(task.key)) !== "absent")
        throw new ItemSkipped(task.to, "already exists.");
      if (task.kind === "download" && (await localKind(task.path)) !== "absent")
        throw new ItemSkipped(task.to, "already exists.");
    }
    switch (task.kind) {
      case "remoteDirectory":
      case "localDirectory":
        // An existing directory is left alone (without --preserve, for the disk), so it is not planned.
        if (
          task.kind === "remoteDirectory"
            ? !this.options.preserve && (await this.remoteKind(task.key)) !== "absent"
            : (await localKind(task.path)) === "directory"
        )
          return;
        this.stats.directories++;
        this.reporter.planned(`mkdir ${task.display}`);
        return;
      case "upload":
      case "download":
        this.stats.files++;
        this.stats.bytes += task.size;
        this.reporter.planned(`${task.kind} ${task.from} -> ${task.to} (${formatBytes(task.size)})`);
        return;
      case "uploadStdin":
        this.stats.files++;
        this.reporter.planned(`upload - -> ${task.to}`);
        return;
      case "downloadStdout":
        this.stats.files++;
        this.stats.bytes += task.size;
        this.reporter.planned(`download ${task.from} -> - (${formatBytes(task.size)})`);
        return;
    }
  }

  private async createRemoteDirectory(task: Extract<Task, { kind: "remoteDirectory" }>): Promise<void> {
    // Without --preserve an existing directory keeps its permissions, as with cp.
    const result = await this.retry(task.display, true, (signal) =>
      this.objects.putObject(`${task.key}/`, new Uint8Array(0), {
        mode: task.mode,
        signal,
        ifNoneMatch: !this.options.preserve,
      }),
    );
    if (result.kind === "written") {
      this.stats.directories++;
      this.reporter.createdDirectory(task.display);
    }
  }

  private async createLocalDirectory(task: Extract<Task, { kind: "localDirectory" }>): Promise<void> {
    const existed = (await localKind(task.path)) === "directory";
    try {
      await mkdir(task.path, { recursive: true });
    } catch (error) {
      throw new ItemError(task.display, localReason(error));
    }
    if (!existed) {
      this.stats.directories++;
      this.reporter.createdDirectory(task.display);
    }
  }

  private async upload(task: Extract<Task, { kind: "upload" }>): Promise<void> {
    if (task.size > this.tuning.multipartThreshold) {
      await this.uploadMultipart(task.key, task.to, task.mode, task.size, async (offset, length) => {
        const handle = await open(task.path, "r").catch((error: unknown) => {
          throw new ItemError(task.from, localReason(error));
        });
        try {
          return await readExactly(handle, offset, length, task.from);
        } finally {
          await handle.close();
        }
      });
      this.completed(task.from, task.to, task.size);
      return;
    }
    // A failure reading the local file reaches fetch as a broken request body,
    // which looks like a network error. It is kept here and reported as what it
    // is, without the retries an ambiguous write would get.
    const local: { failure: ItemError | null } = { failure: null };
    const result = await this.retry(task.to, !this.options.noClobber, async (signal) => {
      try {
        return await this.requests.with(() =>
          this.objects.putObject(
            task.key,
            {
              length: task.size,
              stream: () =>
                fileStream(
                  task.path,
                  task.size,
                  task.from,
                  (bytes) => this.moved(bytes),
                  (failure) => {
                    local.failure = failure;
                  },
                ),
            },
            { mode: task.mode, signal: requestSignal(signal, task.size), ifNoneMatch: this.options.noClobber },
          ),
        );
      } catch (error) {
        throw local.failure ?? error;
      }
    });
    if (result.kind === "exists") throw new ItemSkipped(task.to, "already exists.");
    this.completed(task.from, task.to, task.size);
  }

  private async uploadStdin(task: Extract<Task, { kind: "uploadStdin" }>): Promise<void> {
    const chunks = partChunks(this.io.stdin, this.tuning.partBytes, this.signal);
    const first = await chunks.next();
    const head = first.done === true ? new Uint8Array(0) : first.value;
    const second = first.done === true ? { done: true as const, value: undefined } : await chunks.next();
    if (second.done === true) {
      const result = await this.retry(task.to, !this.options.noClobber, (signal) =>
        this.requests.with(() =>
          this.objects.putObject(task.key, head, {
            mode: 0o644,
            signal: requestSignal(signal, head.byteLength),
            ifNoneMatch: this.options.noClobber,
          }),
        ),
      );
      if (result.kind === "exists") throw new ItemSkipped(task.to, "already exists.");
      this.moved(head.byteLength);
      this.completed("-", task.to, head.byteLength);
      return;
    }
    let total = 0;
    const parts = (async function* () {
      for (const part of [head, second.value]) {
        total += part.byteLength;
        yield part;
      }
      for (let next = await chunks.next(); next.done !== true; next = await chunks.next()) {
        total += next.value.byteLength;
        yield next.value;
      }
    })();
    await this.uploadParts(task.key, task.to, 0o644, parts);
    this.completed("-", task.to, total);
  }

  /**
   * Upload a file of known size in parts read on demand.
   *
   * @param key - Destination object key
   * @param shown - Destination as written, used in reports
   * @param mode - POSIX permission bits recorded on the object
   * @param size - Total file size in bytes; part size grows beyond the configured size when needed to stay within the part-count limit
   * @param read - Reads `length` bytes at byte `offset` of the source, failing if the file has become shorter
   */
  private async uploadMultipart(
    key: string,
    shown: string,
    mode: number,
    size: number,
    read: (offset: number, length: number) => Promise<Uint8Array>,
  ): Promise<void> {
    const partBytes = Math.max(this.tuning.partBytes, Math.ceil(size / MAX_PARTS / MIB) * MIB);
    const parts = (async function* () {
      for (let offset = 0; offset < size; offset += partBytes)
        yield await read(offset, Math.min(partBytes, size - offset));
    })();
    await this.uploadParts(key, shown, mode, parts);
  }

  /**
   * The multipart protocol: create, upload parts (each holding a request slot
   * while its bytes are in memory), complete, and abort on any failure.
   *
   * @param key - Destination object key
   * @param shown - Destination as written, used in reports
   * @param mode - POSIX permission bits recorded on the object
   * @param parts - Sequential part payloads; each is uploaded once and numbered from 1
   */
  private async uploadParts(key: string, shown: string, mode: number, parts: AsyncIterator<Uint8Array>): Promise<void> {
    if (this.options.noClobber && (await this.remoteKind(key)) !== "absent")
      throw new ItemSkipped(shown, "already exists.");
    const uploadId = await this.retry(shown, true, (signal) =>
      this.requests.with(() => this.objects.createMultipartUpload(key, mode, requestSignal(signal, 0))),
    );
    const etags: { partNumber: number; etag: string }[] = [];
    const inFlight = new Set<Promise<void>>();
    let failure: unknown = null;
    try {
      let partNumber = 0;
      while (failure === null && !this.signal.aborted) {
        // Hold a request slot before reading, so at most --parallel parts are in memory.
        await this.requests.acquire();
        let next: IteratorResult<Uint8Array>;
        try {
          next = await parts.next();
        } catch (error) {
          this.requests.release();
          throw error;
        }
        if (next.done === true) {
          this.requests.release();
          break;
        }
        const bytes = next.value;
        const number = ++partNumber;
        if (number > MAX_PARTS) {
          this.requests.release();
          throw new ItemError(shown, `needs more than ${MAX_PARTS} parts; it is too large to upload.`);
        }
        const upload = this.retry(shown, true, (signal) =>
          this.objects.uploadPart(key, uploadId, number, bytes, requestSignal(signal, bytes.byteLength)),
        )
          .then((etag) => {
            etags.push({ partNumber: number, etag });
            this.moved(bytes.byteLength);
          })
          .catch((error: unknown) => {
            failure ??= error;
          })
          .finally(() => {
            this.requests.release();
            inFlight.delete(upload);
          });
        inFlight.add(upload);
      }
      await Promise.all(inFlight);
      if (failure !== null) throw failure;
      if (this.signal.aborted) throw new ItemError(shown, "interrupted.");
      etags.sort((left, right) => left.partNumber - right.partNumber);
      if (etags.length === 0) etags.push({ partNumber: 1, etag: await this.emptyPart(key, uploadId, shown) });
      await this.complete(key, uploadId, etags, shown);
    } catch (error) {
      await Promise.allSettled(inFlight);
      await this.objects.abortMultipartUpload(key, uploadId, AbortSignal.timeout(10_000)).catch(() => undefined);
      throw error;
    }
  }

  private async emptyPart(key: string, uploadId: string, shown: string): Promise<string> {
    return await this.retry(shown, true, (signal) =>
      this.objects.uploadPart(key, uploadId, 1, new Uint8Array(0), requestSignal(signal, 0)),
    );
  }

  private async complete(
    key: string,
    uploadId: string,
    parts: readonly { partNumber: number; etag: string }[],
    shown: string,
  ): Promise<void> {
    let ambiguous = false;
    const result = await this.retry(shown, true, async (signal) => {
      try {
        return await this.objects.completeMultipartUpload(key, uploadId, parts, {
          signal: requestSignal(signal, 0),
          ifNoneMatch: this.options.noClobber,
        });
      } catch (error) {
        if (error instanceof DomainError && error.code === "OUTCOME_UNKNOWN") ambiguous = true;
        throw error;
      }
    });
    if (result.kind === "written") return;
    if (result.kind === "exists") {
      if (ambiguous) throw new ItemError(shown, "may or may not have been written; check it before copying again.");
      throw new ItemSkipped(shown, "already exists.");
    }
    // NoSuchUpload after an ambiguous attempt: that attempt completed it if the object now has every part.
    const metadata = await this.objects.head(key).catch(() => null);
    if (!ambiguous || metadata === null || !(metadata.etag ?? "").endsWith(`-${parts.length}`))
      throw new ItemError(shown, "may or may not have been written; check it before copying again.");
  }

  private async download(task: Extract<Task, { kind: "download" }>): Promise<void> {
    const existing = await localKind(task.path);
    if (existing === "directory") throw new ItemError(task.to, "is a directory; a file cannot replace it.");
    if (existing !== "absent" && this.options.noClobber) throw new ItemSkipped(task.to, "already exists.");
    const directory = dirname(task.path);
    try {
      await mkdir(directory, { recursive: true });
    } catch (error) {
      throw new ItemError(task.to, localReason(error));
    }
    const temporary = join(directory, `.${basename(task.path)}.archil-${randomBytes(4).toString("hex")}.part`);
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(temporary, "wx", 0o666);
    } catch (error) {
      throw new ItemError(task.to, localReason(error));
    }
    let placed = false;
    try {
      let position = 0;
      const bytes = await this.receive(task.key, task.from, {
        write: async (chunk) => {
          await handle.write(chunk, 0, chunk.byteLength, position);
          position += chunk.byteLength;
        },
        restart: async () => {
          await handle.truncate(0);
          position = 0;
        },
      });
      await handle.close();
      if (this.options.noClobber) {
        try {
          await link(temporary, task.path);
        } catch (error) {
          if (isCode(error, "EEXIST")) throw new ItemSkipped(task.to, "already exists.");
          throw error;
        }
        placed = true;
        await unlink(temporary);
      } else {
        await rename(temporary, task.path);
        placed = true;
      }
      this.completed(task.from, task.to, bytes);
    } catch (error) {
      await handle.close().catch(() => undefined);
      if (!placed || this.options.noClobber) await unlink(temporary).catch(() => undefined);
      if (error instanceof ItemError || error instanceof ItemSkipped) throw error;
      throw new ItemError(task.to, localReason(error));
    }
  }

  private async downloadToStdout(task: Extract<Task, { kind: "downloadStdout" }>): Promise<void> {
    const stdout = this.io.stdout;
    let emitted = 0;
    // A reader that goes away (`| head`) surfaces as an error event on stdout,
    // possibly after the write that caused it returned. One listener is installed
    // for the whole run, so a late event is never an unhandled one and several
    // sources written to standard output do not each add their own.
    const closed = this.stdoutClosed;
    if (!closed.listening) {
      closed.listening = true;
      stdout.on("error", () => {
        closed.failed = true;
        closed.wake?.();
      });
    }
    const failure = (): ItemError => new ItemError(task.from, "standard output was closed before the copy finished.");
    const bytes = await this.receive(task.key, task.from, {
      write: async (chunk) => {
        if (closed.failed) throw failure();
        emitted += chunk.byteLength;
        if (!stdout.write(chunk))
          await new Promise<void>((resolve) => {
            const finish = (): void => {
              stdout.removeListener("drain", finish);
              closed.wake = null;
              resolve();
            };
            closed.wake = finish;
            stdout.once("drain", finish);
          });
        if (closed.failed) throw failure();
      },
      restart: async () => {
        if (emitted > 0) throw new ItemError(task.from, "changed while it was being written to standard output.");
      },
    });
    this.completed(task.from, "-", bytes);
  }

  /**
   * Stream one object into `sink`, resuming with a ranged read pinned to the
   * first response's ETag after a transient failure.
   *
   * @param key - Object key to download
   * @param shown - Source as written, used in reports
   * @param sink - Receives bytes in order; `restart` is called when a retry must start over because the object changed, and may throw to refuse
   * @param sink.write - Consumes one chunk and resolves when it can accept more
   * @param sink.restart - Discards partial output before a full re-download begins
   * @returns Total bytes delivered to the sink
   */
  private async receive(
    key: string,
    shown: string,
    sink: { write(chunk: Uint8Array): Promise<void>; restart(): Promise<void> },
  ): Promise<number> {
    let received = 0;
    let etag: string | null = null;
    for (let attempt = 1; ; attempt++) {
      const receivedBefore = received;
      const watchdog = new AbortController();
      const signal = AbortSignal.any([this.signal, watchdog.signal]);
      await this.requests.acquire();
      try {
        const opened = await this.objects.openRead(key, { signal, offset: received, ifMatch: etag });
        if (opened.kind === "notFound") throw new ItemError(shown, "no longer exists.");
        if (opened.kind === "changed") throw new ItemError(shown, "changed while it was being copied.");
        etag ??= opened.etag;
        if (opened.offset !== received) {
          await sink.restart();
          received = 0;
        }
        const reader = opened.body.getReader();
        try {
          for (;;) {
            // The idle limit covers only the wait for the service; time the
            // consumer takes to accept a chunk (a paused pager) is not idleness.
            const timer = setTimeout(() => watchdog.abort(timeoutReason()), this.tuning.idleMs);
            let chunk: Awaited<ReturnType<typeof reader.read>>;
            try {
              chunk = await reader.read();
            } finally {
              clearTimeout(timer);
            }
            if (chunk.done) break;
            await sink.write(chunk.value);
            received += chunk.value.byteLength;
            this.moved(chunk.value.byteLength);
          }
        } finally {
          reader.releaseLock();
        }
        return received;
      } catch (error) {
        if (error instanceof ItemError || error instanceof ItemSkipped) throw error;
        if (error instanceof DomainError && error.code === "UNSUPPORTED_FILE_TYPE")
          throw new ItemSkipped(shown, "is a symlink or special file, which the object API cannot read.");
        if (this.signal.aborted) throw new ItemError(shown, "interrupted.");
        const retryable = !(error instanceof DomainError) || error.context.retryable === true;
        // An attempt that delivered bytes made progress, so the attempts start over.
        if (received > receivedBefore) attempt = 0;
        if (!retryable || attempt >= ATTEMPTS) throw new ItemError(shown, errorMessage(error));
      } finally {
        this.requests.release();
      }
      await backoff(attempt, this.signal);
    }
  }

  /**
   * Run `send` until it succeeds, retrying failures marked retryable (and unknown outcomes when `repeatable`).
   *
   * @param shown - Item name used in failure reports
   * @param repeatable - Whether replaying the request is safe, which also allows retrying an `OUTCOME_UNKNOWN` result
   * @param send - Performs one attempt with the run-wide abort signal
   * @returns The result of the first successful attempt
   */
  private async retry<T>(shown: string, repeatable: boolean, send: (signal: AbortSignal) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await send(this.signal);
      } catch (error) {
        if (error instanceof ItemError || error instanceof ItemSkipped) throw error;
        if (this.signal.aborted) throw new ItemError(shown, "interrupted.");
        const unknown = error instanceof DomainError && error.code === "OUTCOME_UNKNOWN";
        const retryable =
          (!(error instanceof DomainError) && !isAbortError(error)) ||
          (error instanceof DomainError && error.context.retryable === true && (repeatable || !unknown));
        if (!retryable || attempt >= ATTEMPTS)
          throw new ItemError(shown, error instanceof DomainError ? error.message : localReason(error));
      }
      await backoff(attempt, this.signal);
    }
  }

  private moved(bytes: number): void {
    if (bytes > 0) this.reporter.progress(bytes);
  }

  private completed(from: string, to: string, bytes: number): void {
    this.stats.files++;
    this.stats.bytes += bytes;
    this.reporter.copied(from, to, bytes);
  }
}

/**
 * Any failure as an item outcome: item errors pass through, others are described for `subject`.
 *
 * @param subject - Item name used when the failure has to be wrapped
 * @param error - Caught value of any type
 * @returns The original item outcome, or a new item error carrying a sanitized reason
 */
function asItem(subject: string, error: unknown): ItemError | ItemSkipped {
  if (error instanceof ItemError || error instanceof ItemSkipped) return error;
  return new ItemError(subject, error instanceof DomainError ? error.message : localReason(error));
}

function taskSubject(task: Task): string {
  switch (task.kind) {
    case "remoteDirectory":
    case "localDirectory":
      return task.display;
    case "downloadStdout":
      return task.from;
    default:
      return task.to;
  }
}

type RemoteKind = "file" | "directory" | "absent";
type LocalKind = "file" | "directory" | "other" | "absent";

async function localKind(path: string): Promise<LocalKind> {
  try {
    const info = await stat(path);
    return info.isDirectory() ? "directory" : info.isFile() ? "file" : "other";
  } catch (error) {
    if (isCode(error, "ENOENT")) return "absent";
    throw new ItemError(path, localReason(error));
  }
}

/**
 * A missing named SOURCE fails; a broken symlink found inside a directory is skipped.
 *
 * @param shown - Path as written, used in reports
 * @param run - Performs the stat call
 * @param missing - Whether a missing entry fails the item (named SOURCE) or skips it (found during traversal)
 * @returns The file status returned by `run`
 */
async function statOrFail(shown: string, run: () => Promise<Stats>, missing: "fail" | "skip"): Promise<Stats> {
  try {
    return await run();
  } catch (error) {
    if (isCode(error, "ENOENT") && missing === "skip") throw new ItemSkipped(shown, "is a broken symlink.");
    if (isCode(error, "ENOENT")) throw new ItemError(shown, "does not exist.");
    throw new ItemError(shown, localReason(error));
  }
}

/**
 * Read exactly `length` bytes at `offset`; a shorter file means it changed.
 *
 * @param handle - Open local file
 * @param offset - Byte position to read from
 * @param length - Number of bytes required
 * @param shown - Path as written, used in the failure report
 * @returns A buffer of exactly `length` bytes
 */
async function readExactly(
  handle: Awaited<ReturnType<typeof open>>,
  offset: number,
  length: number,
  shown: string,
): Promise<Uint8Array> {
  const buffer = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
    if (bytesRead === 0) throw new ItemError(shown, "became shorter while it was being copied.");
    filled += bytesRead;
  }
  return buffer;
}

/**
 * A stream of exactly `length` bytes of `path`; shorter means the file changed.
 *
 * @param path - Local file to read, opened lazily on the first pull and closed on completion or cancel
 * @param length - Byte count promised to the consumer, taken from the earlier stat
 * @param shown - Path as written, used in the failure report
 * @param onChunk - Called with the size of each chunk read, for progress reporting
 * @param onFailure - Called once with the local failure (cannot open, cannot read, became shorter) before the stream errors
 * @returns A byte stream that errors if the file cannot be read or ends before `length` bytes
 */
function fileStream(
  path: string,
  length: number,
  shown: string,
  onChunk: (bytes: number) => void,
  onFailure: (failure: ItemError) => void,
): ReadableStream<Uint8Array> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  let position = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        handle ??= await open(path, "r");
        if (position >= length) {
          await handle.close();
          controller.close();
          return;
        }
        const buffer = new Uint8Array(Math.min(READ_CHUNK, length - position));
        const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, position);
        if (bytesRead === 0) throw new ItemError(shown, "became shorter while it was being copied.");
        position += bytesRead;
        onChunk(bytesRead);
        controller.enqueue(buffer.subarray(0, bytesRead));
      } catch (error) {
        const failure = error instanceof ItemError ? error : new ItemError(shown, localReason(error));
        await handle?.close().catch(() => undefined);
        onFailure(failure);
        controller.error(failure);
      }
    },
    async cancel() {
      await handle?.close();
    },
  });
}

/**
 * Iterate `input`, stopping with an error as soon as `signal` aborts, even
 * while a read is blocked (standard input from a terminal or an idle pipe).
 *
 * @param input - Source stream
 * @param signal - Abort signal that ends the iteration
 * @returns The stream's chunks in order
 * @throws {Error} When `signal` aborts before the input ends
 */
async function* untilAborted(input: NodeJS.ReadableStream, signal: AbortSignal): AsyncGenerator<string | Buffer> {
  const iterator = input[Symbol.asyncIterator]();
  let abort: (() => void) | null = null;
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(new Error("interrupted."));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  // The read still pending at an abort settles later, with nobody waiting for it.
  aborted.catch(() => undefined);
  try {
    for (;;) {
      const next = await Promise.race([iterator.next(), aborted]);
      if (next.done === true) return;
      yield next.value;
    }
  } finally {
    if (abort !== null) signal.removeEventListener("abort", abort);
  }
}

/**
 * Regroup a byte stream into chunks of exactly `size` bytes (the last may be shorter).
 *
 * @param input - Source stream; string chunks are encoded as UTF-8
 * @param size - Chunk size in bytes, the multipart part size
 * @param signal - Abort signal; aborting ends a read that is blocked waiting for input
 * @returns Chunks of `size` bytes, with a shorter final chunk when the input does not divide evenly
 * @throws {Error} When `signal` aborts before the input ends
 */
async function* partChunks(
  input: NodeJS.ReadableStream,
  size: number,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  let buffer = new Uint8Array(size);
  let filled = 0;
  for await (const chunk of untilAborted(input, signal)) {
    let data = typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk);
    while (data.byteLength > 0) {
      const take = Math.min(size - filled, data.byteLength);
      buffer.set(data.subarray(0, take), filled);
      filled += take;
      data = data.subarray(take);
      if (filled === size) {
        yield buffer;
        buffer = new Uint8Array(size);
        filled = 0;
      }
    }
  }
  if (filled > 0) yield buffer.subarray(0, filled);
}

function requestSignal(signal: AbortSignal, bytes: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(REQUEST_BASE_MS + Math.ceil(bytes / MIB) * PER_MIB_MS)]);
}

async function backoff(attempt: number, signal: AbortSignal): Promise<void> {
  const ms = 500 * 2 ** (attempt - 1);
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function timeoutReason(): Error {
  const error = new Error("no data arrived for 60 seconds");
  error.name = "TimeoutError";
  return error;
}

function identity(info: Stats): string {
  return `${info.dev}:${info.ino}`;
}

function joinKey(base: string, relative: string): string {
  if (base === "") return relative;
  if (relative === "") return base;
  return `${base}/${relative}`;
}

function remoteName(key: string): string {
  return `archil:${key}`;
}

function display(operand: Operand): string {
  return operand.kind === "remote" ? remoteName(operand.key) : operand.written;
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function localReason(error: unknown): string {
  if (error instanceof Error && "code" in error) {
    const reasons: Record<string, string> = {
      ENOENT: "does not exist.",
      EACCES: "permission denied.",
      EPERM: "operation not permitted.",
      EISDIR: "is a directory.",
      ENOTDIR: "a component of the path is not a directory.",
      EEXIST: "already exists.",
      ENOSPC: "no space left on the local device.",
      EROFS: "the local file system is read-only.",
    };
    const reason = typeof error.code === "string" ? reasons[error.code] : undefined;
    if (reason !== undefined) return reason;
  }
  return sanitize(errorMessage(error));
}

/**
 * Format a byte count for human-readable reports.
 *
 * @param bytes - Size in bytes
 * @returns The count in bytes below 1 KiB, otherwise scaled to KiB, MiB, GiB or TiB
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

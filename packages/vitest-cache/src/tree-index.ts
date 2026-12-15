/**
 * Runtime-retained installed-tree records and per-project packed inventories.
 *
 * A packed inventory replaces one record read per installed package with one
 * read per project and session. Its entries are candidate observations, not
 * outcomes: every pass still freshly verifies each member's metadata and
 * applies the digest store's timestamp rules before reusing a digest, exactly
 * as it does with individual records. A missing, truncated, corrupt or
 * unsafe pack is ignored, so the store falls back to individual records and
 * recomputation. Writes replace the pack through a private temporary file
 * and rename; concurrent writers can lose each other's optimization work but
 * never affect correctness.
 *
 * @summary Retain installed-tree records across passes and pack them per project.
 */
import { hash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type DigestRecord, isDigestRecord, isStatEntry, type StatEntry } from './digest-store.ts';
import { errnoCode } from './errors.ts';
import { filesystemMetadata, lstatMetadata, withFilesystemStream } from './filesystem-batch.ts';
import { readContent } from './filesystem-content.ts';
import { profileCount, profileSpan, profileSpanSync } from './profile.ts';
import { currentUid } from './publication.ts';

/** Manifest dependency declarations read while `package.json` had exactly `stat`. */
export type ManifestObservation = { stat: StatEntry; recordedAtNs: string; declarations: [string, string][] };
/** One installed tree's stored record and, when known, its manifest declarations. */
export type TreeEntry = { record: DigestRecord; manifest: ManifestObservation | null };
/** A project's packed inventory, as loaded, plus what this session reached and found installed. */
export type TreePack = {
  file: string;
  loaded: Map<string, TreeEntry>;
  signature: string | null;
  reached: Set<string>;
  installed: Set<string> | null;
  /** The directory list `installed` was built from, so repeated commands of a phase reuse the set. */
  installedFrom: readonly string[] | null;
};

const packSchema = 1;
const packKind = 'vitest-cache-tree-pack';
const maximumPackBytes = 512 * 1024 * 1024;
const declarationKinds = new Set(['required', 'optional', 'peer', 'optional-peer']);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function freeze<T>(value: T): T {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item !== 'object' || item === null || Object.isFrozen(item)) continue;
    Object.freeze(item);
    for (const nested of Object.values(item)) pending.push(nested);
  }
  return value;
}

function isManifestObservation(value: unknown): value is ManifestObservation {
  return (
    isObject(value) &&
    isStatEntry(value.stat) &&
    value.stat.relative === 'package.json' &&
    value.stat.type === 'file' &&
    typeof value.recordedAtNs === 'string' &&
    /^-?\d+$/.test(value.recordedAtNs) &&
    Array.isArray(value.declarations) &&
    value.declarations.every(
      (entry: unknown) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === 'string' &&
        entry[0] !== '' &&
        typeof entry[1] === 'string' &&
        declarationKinds.has(entry[1])
    )
  );
}

function isTreeEntry(directory: string, value: unknown): value is TreeEntry {
  return (
    isObject(value) &&
    isDigestRecord(value.record) &&
    value.record.path === directory &&
    value.record.inventory !== undefined &&
    (value.manifest === null || isManifestObservation(value.manifest))
  );
}

function statSignature(stat: fs.BigIntStats) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function sameEntry(left: TreeEntry | undefined, right: TreeEntry) {
  return left === right || (left !== undefined && JSON.stringify(left) === JSON.stringify(right));
}

/**
 * Parse and fully validate a pack file's bytes.
 *
 * @param source - Complete file bytes: one JSON header line, then the JSON payload.
 * @returns Validated, frozen entries, or null for any malformed, truncated or corrupt pack.
 */
export function parseTreePack(source: Buffer): Map<string, TreeEntry> | null {
  const newline = source.indexOf(10);
  if (newline < 0) return null;
  let header: unknown;
  try {
    header = JSON.parse(source.subarray(0, newline).toString('utf8'));
  } catch {
    return null;
  }
  if (
    !isObject(header) ||
    header.kind !== packKind ||
    header.schema !== packSchema ||
    typeof header.bytes !== 'number' ||
    typeof header.sha256 !== 'string'
  )
    return null;
  const payload = source.subarray(newline + 1);
  if (payload.length !== header.bytes || hash('sha256', payload, 'hex') !== header.sha256) return null;
  let value: unknown;
  try {
    value = JSON.parse(payload.toString('utf8'));
  } catch {
    return null;
  }
  if (!isObject(value) || !Array.isArray(value.entries)) return null;
  const entries = new Map<string, TreeEntry>();
  for (const item of value.entries as unknown[]) {
    if (!Array.isArray(item) || item.length !== 2) return null;
    const [directory, entry] = item;
    if (typeof directory !== 'string' || !path.isAbsolute(directory) || entries.has(directory)) return null;
    if (!isTreeEntry(directory, entry)) return null;
    entries.set(directory, freeze(entry));
  }
  return entries;
}

/**
 * Serialize entries in directory order with an integrity header.
 *
 * @param entries - Entries to store.
 * @returns Complete pack file bytes.
 */
export function serializeTreePack(entries: Map<string, TreeEntry>): Buffer {
  const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const payload = Buffer.from(JSON.stringify({ entries: sorted }), 'utf8');
  const header = JSON.stringify({
    kind: packKind,
    schema: packSchema,
    bytes: payload.length,
    sha256: hash('sha256', payload, 'hex')
  });
  return Buffer.concat([Buffer.from(`${header}\n`, 'utf8'), payload]);
}

/** Installed-tree records retained by the fingerprint runtime's closure role for one digest folder. */
export class TreeIndex {
  readonly folder: string;
  private readonly entries = new Map<string, TreeEntry>();
  private readonly packs = new Map<string, TreePack>();

  /**
   * Retain records for one owned digest folder.
   * @param folder - The digest store's persistent folder.
   */
  constructor(folder: string) {
    this.folder = folder;
  }

  /**
   * The retained entry for a physical tree directory.
   * @param directory - Physical installed package directory.
   * @returns Retained entry or null.
   */
  get(directory: string): TreeEntry | null {
    return this.entries.get(directory) ?? null;
  }

  /**
   * Retain a tree record, keeping a known manifest observation, which is validated separately against fresh metadata.
   * @param directory - Physical installed package directory.
   * @param record - Validated tree record with an inventory.
   */
  remember(directory: string, record: DigestRecord) {
    const prior = this.entries.get(directory);
    if (prior?.record === record) return;
    this.entries.set(directory, freeze({ record, manifest: prior?.manifest ?? null }));
  }

  /**
   * Retain manifest declarations for a directory whose tree record is retained.
   * @param directory - Physical installed package directory.
   * @param manifest - Declarations and the stable `package.json` metadata they were read under.
   */
  rememberManifest(directory: string, manifest: ManifestObservation) {
    const prior = this.entries.get(directory);
    if (!prior) return;
    this.entries.set(directory, freeze({ record: prior.record, manifest }));
  }

  private packFile(projectRoot: string) {
    return path.join(this.folder, 'packs', `${hash('sha256', `tree-pack\0${path.resolve(projectRoot)}`, 'hex')}.pack`);
  }

  private async packsFolder() {
    const folder = path.join(this.folder, 'packs');
    await filesystemMetadata(() => fs.promises.mkdir(folder, { recursive: true, mode: 0o700 }));
    const stat = await lstatMetadata(folder);
    if (!stat.isDirectory() || stat.uid !== BigInt(currentUid()) || (stat.mode & 0o022n) !== 0n)
      throw new Error(`unsafe tree pack folder: ${folder}`);
    return folder;
  }

  /**
   * Load a project's pack once per runtime, again only when the file changed, and retain its entries.
   * @param projectRoot - Configured project root naming the pack.
   * @returns The project's pack state.
   * @throws For unsafe pack storage or unexpected filesystem failures; malformed packs are ignored.
   */
  async usePack(projectRoot: string): Promise<TreePack> {
    const file = this.packFile(projectRoot);
    let pack = this.packs.get(file);
    let stat: fs.BigIntStats | null;
    try {
      stat = await lstatMetadata(file);
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT' && errnoCode(error) !== 'ENOTDIR') throw error;
      stat = null;
    }
    const signature = stat ? statSignature(stat) : null;
    if (pack && pack.signature === signature) return pack;
    let loaded = new Map<string, TreeEntry>();
    if (stat) {
      const safe =
        stat.isFile() &&
        stat.uid === BigInt(currentUid()) &&
        (stat.mode & 0o022n) === 0n &&
        stat.size <= BigInt(maximumPackBytes);
      if (safe) {
        const source = await profileSpan('pack.read', () => readContent(file));
        profileCount('bytes.treePack', source.length);
        loaded = profileSpanSync('pack.parse', () => parseTreePack(source)) ?? new Map();
        profileCount(loaded.size ? 'pack.loaded' : 'pack.invalid');
      } else profileCount('pack.unsafe');
    }
    for (const [directory, entry] of loaded) if (!this.entries.has(directory)) this.entries.set(directory, entry);
    pack = {
      file,
      loaded,
      signature,
      reached: pack?.reached ?? new Set(),
      installed: pack?.installed ?? null,
      installedFrom: pack?.installedFrom ?? null
    };
    this.packs.set(file, pack);
    return pack;
  }

  /**
   * Record that this session reached a tree for a project.
   * @param pack - Project pack.
   * @param directory - Physical installed package directory.
   */
  reach(pack: TreePack, directory: string) {
    pack.reached.add(directory);
  }

  /**
   * Record the physical installed package directories currently present, for pruning.
   * @param pack - Project pack.
   * @param directories - Physical locations from the current installation state.
   */
  setInstalled(pack: TreePack, directories: readonly string[]) {
    if (pack.installedFrom === directories) return;
    pack.installed = new Set(directories);
    pack.installedFrom = directories;
  }

  /**
   * Write every pack whose content changed this session: reached trees updated, uninstalled trees pruned.
   * @returns Number of packs written.
   * @throws For unsafe pack storage or write failures.
   */
  async flush(): Promise<number> {
    let written = 0;
    for (const pack of this.packs.values()) {
      if (!pack.reached.size) continue;
      const next = new Map(pack.loaded);
      let dirty = false;
      if (pack.installed) {
        for (const directory of next.keys()) {
          if (!pack.installed.has(directory)) {
            next.delete(directory);
            dirty = true;
          }
        }
      }
      for (const directory of pack.reached) {
        const current = this.entries.get(directory);
        if (!current) continue;
        if (!sameEntry(next.get(directory), current)) {
          next.set(directory, current);
          dirty = true;
        }
      }
      pack.reached.clear();
      if (!dirty) continue;
      const folder = await this.packsFolder();
      const temporary = path.join(folder, `.${randomUUID()}.tmp`);
      const bytes = profileSpanSync('pack.serialize', () => serializeTreePack(next));
      try {
        await withFilesystemStream(() => fs.promises.writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 }));
        await filesystemMetadata(() => fs.promises.rename(temporary, pack.file));
      } finally {
        await filesystemMetadata(() => fs.promises.rm(temporary, { force: true }));
      }
      profileCount('writes.treePacks');
      profileCount('bytes.treePackWritten', bytes.length);
      const stat = await lstatMetadata(pack.file);
      pack.loaded = next;
      pack.signature = statSignature(stat);
      written++;
    }
    return written;
  }
}

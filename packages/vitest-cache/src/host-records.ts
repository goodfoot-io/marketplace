/**
 * Reuse host graphs across passes and processes once every recorded observation still holds.
 *
 * A record names the host graph a walk discovered and every observation the walk
 * depended on: candidate probes (including absent candidates), physical paths,
 * `node_modules` search directories, and signatures of every file it read,
 * including the resolver's own code and Vite. Each pass re-observes all of
 * them; a record is used only when every one still matches and each read file
 * predates the record by the racy window. Anything else walks the graph again.
 * Records are candidates, never outcomes: a missing, truncated, corrupt or
 * unsafe record is ignored. Writes replace a record through a private
 * temporary file and rename, so concurrent writers can lose each other's
 * optimization work but never affect correctness.
 *
 * @summary Reuse host graphs across passes and processes once every recorded observation still holds.
 */
import { hash, randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { HostImportAlias } from './contract.ts';
import { errnoCode } from './errors.ts';
import {
  type HostGraph,
  type HostObservations,
  type HostRecord,
  hostRecordHolds,
  type ProbeKind,
  recordHostGraph
} from './host-graph.ts';
import { profileCount, profileSpan } from './profile.ts';
import { currentUid, ownedDirectory } from './publication.ts';

const schema = 1;
const maximumRecordBytes = 16 * 1024 * 1024;
const probeKinds = new Set<ProbeKind>(['file', 'directory', 'other', 'missing']);
const signaturePattern = /^\d+:\d+:\d+:\d+:-?\d+:-?\d+$/;

type HostOptions = { dynamicImports: Record<string, string[]>; importAliases: HostImportAlias[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isAbsoluteKey(key: string) {
  return path.isAbsolute(key);
}

function validObservations(value: unknown): value is HostObservations {
  if (!isRecord(value)) return false;
  const { probes, realpaths, reads, lookupPaths } = value;
  if (!isRecord(probes) || !isRecord(realpaths) || !isRecord(reads) || !isRecord(lookupPaths)) return false;
  for (const [key, kind] of Object.entries(probes)) {
    if (!isAbsoluteKey(key) || typeof kind !== 'string' || !probeKinds.has(kind as ProbeKind)) return false;
  }
  for (const [key, real] of Object.entries(realpaths)) {
    if (!isAbsoluteKey(key) || (real !== null && (typeof real !== 'string' || !path.isAbsolute(real)))) return false;
  }
  for (const [key, signature] of Object.entries(reads)) {
    if (!isAbsoluteKey(key) || typeof signature !== 'string' || !signaturePattern.test(signature)) return false;
  }
  for (const [key, paths] of Object.entries(lookupPaths)) {
    if (!key.includes('\0') || !isAbsoluteKey(key.slice(0, key.lastIndexOf('\0'))) || !isStringArray(paths))
      return false;
  }
  return true;
}

function validGraph(value: unknown): value is HostGraph {
  return (
    isRecord(value) && isStringArray(value.files) && isStringArray(value.externalPaths) && isStringArray(value.declared)
  );
}

/**
 * Parse and validate a stored host record.
 *
 * @param source - Stored record bytes.
 * @param identity - Identity the record must have been written for.
 * @returns The record, or null for any malformed, mismatched or incomplete content.
 */
export function parseHostRecord(source: string, identity: string): HostRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return null;
  }
  if (
    !isRecord(value) ||
    value.schema !== schema ||
    value.identity !== identity ||
    typeof value.recordedAtNs !== 'string' ||
    !/^\d+$/.test(value.recordedAtNs) ||
    !validObservations(value.observations) ||
    !validGraph(value.graph)
  )
    return null;
  return { recordedAtNs: value.recordedAtNs, observations: value.observations, graph: value.graph };
}

/** Per-session host graph records for one cache folder, retained in memory and persisted per identity. */
export class HostRecordStore {
  private readonly folder: string;
  private readonly now: () => bigint;
  private readonly memory = new Map<string, Promise<HostRecord | null>>();
  /** Outcomes of this store's lookups. */
  readonly stats = { walks: 0, reused: 0, stale: 0, invalid: 0, unsafe: 0, unstable: 0 };

  /**
   * Open the record folder; nothing is read until a graph is requested.
   * @param folder - Owned folder holding one record file per host graph identity.
   * @param options - Test hooks.
   * @param options.now - Clock in nanoseconds; defaults to wall-clock time.
   */
  constructor(folder: string, options: { now?: () => bigint } = {}) {
    this.folder = folder;
    this.now = options.now ?? (() => BigInt(Date.now()) * 1_000_000n);
  }

  /**
   * Identify a host walk by everything other than the filesystem that shapes it.
   *
   * @param repositoryRoot - Repository root as given.
   * @param roots - Sorted unique host entrypoints.
   * @param options - Declared dynamic domains and importer redirects.
   * @returns Hex identity naming the record.
   */
  static identity(repositoryRoot: string, roots: string[], options: HostOptions): string {
    return hash(
      'sha256',
      JSON.stringify([
        'host-record',
        schema,
        process.platform,
        process.arch,
        repositoryRoot,
        roots,
        Object.entries(options.dynamicImports).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        options.importAliases
      ]),
      'hex'
    );
  }

  private file(identity: string) {
    return path.join(this.folder, `${identity}.json`);
  }

  private async load(identity: string): Promise<HostRecord | null> {
    const file = this.file(identity);
    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(file, 'r');
    } catch (error) {
      if (errnoCode(error) === 'ENOENT' || errnoCode(error) === 'ENOTDIR') return null;
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== currentUid() || stat.mode & 0o022 || stat.size > maximumRecordBytes) {
        this.stats.unsafe++;
        profileCount('host.records.unsafe');
        return null;
      }
      const source = await handle.readFile('utf8');
      profileCount('bytes.hostRecords', Buffer.byteLength(source));
      const record = parseHostRecord(source, identity);
      if (!record) this.stats.invalid++;
      profileCount(record ? 'host.records.loaded' : 'host.records.invalid');
      return record;
    } finally {
      await handle.close();
    }
  }

  private async save(identity: string, record: HostRecord) {
    const folder = await ownedDirectory(this.folder);
    const temporary = path.join(folder, `.${randomUUID()}.tmp`);
    try {
      await fsp.writeFile(temporary, JSON.stringify({ schema, identity, ...record }), { flag: 'wx', mode: 0o600 });
      await fsp.rename(temporary, this.file(identity));
      profileCount('writes.hostRecords');
    } finally {
      await fsp.rm(temporary, { force: true });
    }
  }

  /**
   * The host graph for these roots: a retained or stored record when every observation still holds, otherwise a fresh walk, whose record is kept when it can prove later walks.
   *
   * @param repositoryRoot - Repository root bounding local modules.
   * @param roots - Sorted unique host entrypoints.
   * @param options - Declared dynamic domains and importer redirects.
   * @returns The host graph a fresh walk would discover now.
   * @throws As `collectHostGraph` does, or for unsafe record storage.
   */
  async graph(repositoryRoot: string, roots: string[], options: HostOptions): Promise<HostGraph> {
    const identity = HostRecordStore.identity(repositoryRoot, roots, options);
    let pending = this.memory.get(identity);
    if (!pending) {
      pending = profileSpan('host.records.load', () => this.load(identity));
      this.memory.set(identity, pending);
    }
    const stored = await pending;
    if (stored && (await profileSpan('host.records.validate', () => hostRecordHolds(stored)))) {
      this.stats.reused++;
      profileCount('host.reused');
      return stored.graph;
    }
    if (stored) {
      this.stats.stale++;
      profileCount('host.records.stale');
    }
    const recordedAtNs = this.now();
    const { graph, record } = await profileSpan('host.walk', () =>
      recordHostGraph(repositoryRoot, roots, options, recordedAtNs)
    );
    this.stats.walks++;
    profileCount('host.walks');
    if (record) {
      this.memory.set(identity, Promise.resolve(record));
      await this.save(identity, record);
    } else {
      this.stats.unstable++;
      profileCount('host.records.unstable');
      this.memory.set(identity, Promise.resolve(null));
    }
    return graph;
  }
}

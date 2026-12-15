/**
 * Pack the import specifiers derived from transformed modules per transform environment, read once per session.
 *
 * A pack holds, for each module, the specifiers its transform produced, whether a
 * dynamic import target was unresolved, the module's stat signature and when the
 * entry was recorded. An entry is used only when the module's signature is unchanged
 * and its newest timestamp predates the entry by the racy window. Entries are
 * candidates for skipping a transform, never resolutions: every specifier is resolved
 * again by Vite in every process. Absent, truncated, corrupt or unsafe packs are
 * ignored; writes replace a pack through a private temporary file and rename, so
 * concurrent writers can lose each other's entries but never affect correctness.
 *
 * @summary Pack the import specifiers derived from transformed modules per transform environment, read once per session.
 */
import { hash, randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { errnoCode } from './errors.ts';
import { profileCount, profileSpan } from './profile.ts';
import { currentUid, ownedDirectory } from './publication.ts';

/** Import specifiers derived from one module under one transform environment. */
export type SpecifierEntry = { signature: string; recordedAtNs: string; unresolved: boolean; specifiers: string[] };
type StoredEntry = [signature: string, recordedAtNs: string, unresolved: boolean, specifiers: string[]];
type Pack = { entries: Map<string, SpecifierEntry>; touched: Set<string>; dirty: boolean };

const schema = 2;
const racyWindowNs = 2_000_000_000n;
const maximumPackBytes = 64 * 1024 * 1024;
/** Above this many entries a flush keeps only those this session used, dropping modules no longer reached. */
const maximumEntries = 50_000;

function isStoredEntry(value: unknown): value is StoredEntry {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    typeof value[0] === 'string' &&
    typeof value[1] === 'string' &&
    /^\d+$/.test(value[1]) &&
    typeof value[2] === 'boolean' &&
    Array.isArray(value[3]) &&
    value[3].every((entry) => typeof entry === 'string')
  );
}

/**
 * Parse and validate a stored specifier pack.
 *
 * @param source - Stored pack bytes.
 * @param environmentKey - Transform environment the pack must have been written for.
 * @returns Entries by absolute module path, or null for any malformed or mismatched content.
 */
export function parseSpecifierPack(source: string, environmentKey: string): Map<string, SpecifierEntry> | null {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const pack = value as Record<string, unknown>;
  if (pack.schema !== schema || pack.environmentKey !== environmentKey) return null;
  const stored = pack.entries;
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return null;
  const entries = new Map<string, SpecifierEntry>();
  for (const [file, entry] of Object.entries(stored)) {
    if (!path.isAbsolute(file) || !isStoredEntry(entry)) return null;
    const [signature, recordedAtNs, unresolved, specifiers] = entry;
    entries.set(file, { signature, recordedAtNs, unresolved, specifiers });
  }
  return entries;
}

/** Session-scoped specifier packs under one owned folder, one per transform environment. */
export class SpecifierPacks {
  private readonly folder: string;
  private readonly packs = new Map<string, Promise<Pack>>();

  /**
   * Open the pack folder; each pack is read on its first lookup.
   * @param folder - Owned folder holding one pack per transform environment.
   */
  constructor(folder: string) {
    this.folder = folder;
  }

  private file(environmentKey: string) {
    return path.join(this.folder, `${hash('sha256', `specifiers\0${environmentKey}`, 'hex')}.json`);
  }

  private async load(environmentKey: string): Promise<Pack> {
    const empty = (): Pack => ({ entries: new Map(), touched: new Set(), dirty: false });
    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(this.file(environmentKey), 'r');
    } catch (error) {
      if (errnoCode(error) === 'ENOENT' || errnoCode(error) === 'ENOTDIR') return empty();
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== currentUid() || stat.mode & 0o022 || stat.size > maximumPackBytes) {
        profileCount('graph.specifierPacks.unsafe');
        return empty();
      }
      const source = await handle.readFile('utf8');
      profileCount('bytes.specifierPacks', Buffer.byteLength(source));
      const entries = parseSpecifierPack(source, environmentKey);
      profileCount(entries ? 'graph.specifierPacks.loaded' : 'graph.specifierPacks.invalid');
      return { entries: entries ?? new Map(), touched: new Set(), dirty: false };
    } finally {
      await handle.close();
    }
  }

  private pack(environmentKey: string) {
    let pack = this.packs.get(environmentKey);
    if (!pack) {
      pack = profileSpan('graph.specifierPacks.load', () => this.load(environmentKey));
      this.packs.set(environmentKey, pack);
    }
    return pack;
  }

  /**
   * The specifiers recorded for a module, when its signature is unchanged and it predates the entry by the racy window.
   *
   * @param environmentKey - Transform environment digest.
   * @param absolute - Absolute module path.
   * @param signature - Current stat signature of the module.
   * @param newestNs - Newest mtime/ctime of the module in nanoseconds.
   * @returns The entry, or null when absent, changed or racy.
   */
  async read(environmentKey: string, absolute: string, signature: string, newestNs: bigint) {
    const pack = await this.pack(environmentKey);
    const entry = pack.entries.get(absolute);
    if (!entry || entry.signature !== signature || newestNs > BigInt(entry.recordedAtNs) - racyWindowNs) return null;
    pack.touched.add(absolute);
    profileCount('graph.specifiers.reused');
    return entry;
  }

  /**
   * Record a module's derived specifiers for later sessions; written at the next flush.
   *
   * @param environmentKey - Transform environment digest.
   * @param absolute - Absolute module path.
   * @param entry - Specifiers, unresolved flag, signature and recording time.
   */
  async write(environmentKey: string, absolute: string, entry: SpecifierEntry) {
    const pack = await this.pack(environmentKey);
    pack.entries.set(absolute, entry);
    pack.touched.add(absolute);
    pack.dirty = true;
  }

  /**
   * Write every pack that gained entries since its last flush.
   *
   * @returns Number of packs written.
   * @throws For unsafe storage or write failures.
   */
  async flush(): Promise<number> {
    let written = 0;
    for (const [environmentKey, pending] of this.packs) {
      const pack = await pending;
      if (!pack.dirty) continue;
      pack.dirty = false;
      const entries =
        pack.entries.size > maximumEntries
          ? [...pack.entries].filter(([file]) => pack.touched.has(file))
          : [...pack.entries];
      const stored: Record<string, StoredEntry> = {};
      for (const [file, entry] of entries)
        stored[file] = [entry.signature, entry.recordedAtNs, entry.unresolved, entry.specifiers];
      const folder = await ownedDirectory(this.folder);
      const temporary = path.join(folder, `.${randomUUID()}.tmp`);
      try {
        const bytes = JSON.stringify({ schema, environmentKey, entries: stored });
        await fsp.writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
        await fsp.rename(temporary, this.file(environmentKey));
        profileCount('writes.specifierPacks');
        profileCount('bytes.specifierPacksWritten', Buffer.byteLength(bytes));
      } finally {
        await fsp.rm(temporary, { force: true });
      }
      written++;
    }
    return written;
  }
}

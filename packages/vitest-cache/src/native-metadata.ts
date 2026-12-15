/**
 * Portable Node-API batches of authoritative physical metadata verification.
 * @summary Copy native inputs and retain the shared filesystem concurrency bound.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { StatEntry } from './digest-store.ts';
import { filesystemBatchSize, filesystemMetadata } from './filesystem-batch.ts';
import { activeProfile, profileCount, profileSample } from './profile.ts';

/**
 * Load a required platform-local addon with an actionable disabled-install diagnostic.
 * @returns Checked dynamically loaded addon value.
 * @throws When the platform or required compiled addon is unavailable.
 */
function loadNative(): unknown {
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    throw new Error('vitest-cache native metadata requires Linux or macOS');
  }
  try {
    return createRequire(import.meta.url)('../build/Release/metadata.node');
  } catch (cause) {
    throw new Error(
      'Required vitest-cache native metadata is unavailable; enable install scripts and install with a C11 compiler',
      { cause }
    );
  }
}
const loaded = loadNative();
if (typeof loaded !== 'object' || loaded === null || !('check' in loaded) || typeof loaded.check !== 'function') {
  throw new Error('Required native metadata addon has an invalid interface');
}
const check = loaded.check;
const signedMinimum = -(1n << 63n);
const signedMaximum = (1n << 63n) - 1n;
const unsignedMaximum = (1n << 64n) - 1n;
const metadataFields: (keyof Pick<StatEntry, 'dev' | 'ino' | 'size' | 'mode' | 'mtimeNs' | 'ctimeNs'>)[] = [
  'dev',
  'ino',
  'size',
  'mode',
  'mtimeNs',
  'ctimeNs'
];

/** Result of freshly checking every member; counts successful physical observations. */
export type MetadataVerification = { matches: boolean; checked: number };

/** Native batches for one snapshot: paths, target flags and baseline rows. Pure inputs, reusable across checks. */
export type PreparedMetadata = {
  batches: { paths: string[]; targets: Buffer; baseline: Buffer; length: number }[];
  /** False when a stored type disagrees with its mode or a field is out of range: the snapshot cannot match. */
  consistent: boolean;
  count: number;
};

/**
 * Convert stored decimal metadata into native batches once; the result holds only inputs, never an outcome.
 * @param directory - Physical installed package directory.
 * @param members - Ordered canonical metadata from the earlier snapshot.
 * @returns Prepared batches, marked inconsistent when the snapshot can never match.
 */
export function prepareNativeMetadata(directory: string, members: readonly StatEntry[]): PreparedMetadata {
  const profile = activeProfile();
  const preparing = profile ? performance.now() : 0;
  let consistent = true;
  const prepared: PreparedMetadata['batches'] = [];
  for (let offset = 0; offset < members.length; offset += filesystemBatchSize) {
    const batch = members.slice(offset, offset + filesystemBatchSize);
    const paths: string[] = [];
    const targets = Buffer.alloc(batch.length);
    const baseline = Buffer.alloc(batch.length * 48);
    for (const [index, member] of batch.entries()) {
      const kind = Number(BigInt(member.mode) & 0o170000n);
      const type =
        kind === 0o120000 ? 'symlink' : kind === 0o040000 ? 'directory' : kind === 0o100000 ? 'file' : 'other';
      if (type !== member.type) consistent = false;
      const target = member.relative.endsWith('\0target');
      targets[index] = target ? 1 : 0;
      paths.push(path.join(directory, target ? member.relative.slice(0, -7) : member.relative));
      for (const [fieldIndex, field] of metadataFields.entries()) {
        const value = BigInt(member[field]);
        const timestamp = field === 'mtimeNs' || field === 'ctimeNs';
        const minimum = timestamp ? signedMinimum : 0n;
        const maximum = timestamp || field === 'size' ? signedMaximum : unsignedMaximum;
        if (value < minimum || value > maximum) return { batches: [], consistent: false, count: members.length };
        baseline.writeBigUInt64LE(BigInt.asUintN(64, value), index * 48 + fieldIndex * 8);
      }
    }
    prepared.push({ paths, targets, baseline, length: batch.length });
  }
  // Converting stored decimal strings to BigInt fields and building the native buffers.
  profile?.record('native.prepare', performance.now() - preparing);
  return { batches: prepared, consistent, count: members.length };
}

/**
 * Check each physical member, freshly resolving effective symlink targets.
 * @param directory - Physical installed package directory.
 * @param members - Ordered canonical metadata from the earlier snapshot.
 * @returns Fresh equality and number of successful lstat observations.
 * @throws Native filesystem errors after the complete started batch drains.
 */
export async function verifyNativeMetadata(
  directory: string,
  members: readonly StatEntry[]
): Promise<MetadataVerification> {
  return checkPreparedMetadata(prepareNativeMetadata(directory, members));
}

type PreparedBatch = PreparedMetadata['batches'][number];
type Pending = {
  batch: PreparedBatch;
  resolve: (value: MetadataVerification) => void;
  reject: (error: unknown) => void;
};

/**
 * Run one native batch under the shared permit budget and validate its result.
 * @param batch - Paths, target flags and baseline rows.
 * @returns Fresh equality and number of successful lstat observations.
 * @throws Native filesystem errors or an invalid native result.
 */
async function runBatch(batch: PreparedBatch): Promise<MetadataVerification> {
  const profile = activeProfile();
  profileCount('native.batches');
  let observed: unknown;
  if (!profile) observed = await filesystemMetadata(() => check(batch.paths, batch.targets, batch.baseline));
  else {
    const queued = performance.now();
    observed = await filesystemMetadata(async () => {
      const started = performance.now();
      // Permit wait, then the addon's libuv queue plus service time, which this layer cannot separate.
      profileSample('native.permitWaitMs', started - queued);
      try {
        return await check(batch.paths, batch.targets, batch.baseline);
      } finally {
        profileSample('native.queueAndServiceMs', performance.now() - started);
      }
    });
  }
  if (
    typeof observed !== 'object' ||
    observed === null ||
    !('matches' in observed) ||
    typeof observed.matches !== 'boolean' ||
    !('checked' in observed) ||
    typeof observed.checked !== 'number' ||
    !Number.isInteger(observed.checked) ||
    observed.checked < 0 ||
    observed.checked > batch.length
  )
    throw new Error('Invalid native metadata result');
  return { matches: observed.matches, checked: observed.checked };
}

// Partial batches from different trees that become ready in the same turn share native calls.
let pending: Pending[] = [];
let flushScheduled = false;

function settleIndividually(items: Pending[]) {
  for (const item of items) runBatch(item.batch).then(item.resolve, item.reject);
}

/**
 * Run each group of queued partial batches as one native call. A combined call can only report that
 * every row matched; on any mismatch, error or short count each owning tree's rows are checked again
 * on their own, so the outcome attributed to each tree always comes from its own fresh observation.
 */
function flushPending() {
  flushScheduled = false;
  const items = pending;
  pending = [];
  let group: Pending[] = [];
  let rows = 0;
  const groups: Pending[][] = [];
  for (const item of items) {
    if (rows + item.batch.length > filesystemBatchSize) {
      groups.push(group);
      group = [];
      rows = 0;
    }
    group.push(item);
    rows += item.batch.length;
  }
  if (group.length) groups.push(group);
  for (const members of groups) {
    if (members.length === 1) {
      settleIndividually(members);
      continue;
    }
    profileCount('native.coalescedBatches', members.length);
    const combined: PreparedBatch = {
      paths: members.flatMap((item) => item.batch.paths),
      targets: Buffer.concat(members.map((item) => item.batch.targets)),
      baseline: Buffer.concat(members.map((item) => item.batch.baseline)),
      length: members.reduce((total, item) => total + item.batch.length, 0)
    };
    runBatch(combined).then(
      (result) => {
        if (result.matches && result.checked === combined.length) {
          for (const item of members) item.resolve({ matches: true, checked: item.batch.length });
        } else {
          profileCount('native.coalescedRechecks');
          settleIndividually(members);
        }
      },
      () => {
        profileCount('native.coalescedRechecks');
        settleIndividually(members);
      }
    );
  }
}

function submitBatch(batch: PreparedBatch): Promise<MetadataVerification> {
  if (batch.length >= filesystemBatchSize) return runBatch(batch);
  return new Promise((resolve, reject) => {
    pending.push({ batch, resolve, reject });
    if (!flushScheduled) {
      flushScheduled = true;
      setImmediate(flushPending);
    }
  });
}

/**
 * Freshly observe every prepared member. Every call performs new filesystem checks.
 * @param metadata - Prepared batches from `prepareNativeMetadata`.
 * @returns Fresh equality and number of successful lstat observations.
 * @throws Native filesystem errors after the complete started batch drains.
 */
export async function checkPreparedMetadata(metadata: PreparedMetadata): Promise<MetadataVerification> {
  if (!metadata.batches.length && !metadata.consistent) return { matches: false, checked: 0 };
  let matches = metadata.consistent;
  profileCount('native.paths', metadata.count);
  // Batches are independent observations: issue them together so the shared permit budget, not
  // one-at-a-time round trips, bounds concurrency, and drain every started batch before failing.
  const settled = await Promise.allSettled(metadata.batches.map(submitBatch));
  let checked = 0;
  for (const result of settled) {
    if (result.status === 'rejected') throw result.reason;
    matches &&= result.value.matches;
    checked += result.value.checked;
  }
  return { matches, checked };
}

/**
 * Pure matching rules that turn a caller's execution reference (full ID, label
 * or ID suffix) into exactly one execution, or a precise failure naming the
 * candidates. The module knows nothing about the execution manager: callers
 * describe their own record type through a small projection.
 *
 * @summary Execution handle resolution by exact ID, label or ID suffix
 */

import { DomainError } from "./errors.js";

/** Shortest ID suffix accepted as a handle. */
export const MIN_SUFFIX_LENGTH = 6;

/** Largest number of near-miss candidates listed for an unknown reference. */
const MAX_NEAR_MISSES = 5;

/** Largest edit distance at which an ID or label counts as a near miss. */
const NEAR_MISS_DISTANCE = 2;

/** What the resolver needs to know about one execution record. */
export interface HandleCandidate {
  executionId: string;
  label: string | null;
  status: string;
  serverInstanceId: string;
}

/** The record a reference resolved to, and which rule matched it. */
export type HandleMatch<T> = { kind: "exact" | "label" | "suffix"; target: T };

/**
 * Resolve a reference to one execution.
 *
 * Order: an exact ID in either source wins; otherwise the distinct executions
 * matching by label (this instance's records only) or by ID suffix of at least
 * {@link MIN_SUFFIX_LENGTH} characters (either source) must number exactly one.
 *
 * @param reference - Full execution ID, exact label, or ID suffix
 * @param current - This instance's retained records
 * @param persisted - Registry records from earlier and other live instances
 * @param describe - Projection of a record onto its handle fields
 * @returns The single matching record and the rule that matched it
 * @throws DomainError EXECUTION_AMBIGUOUS when several executions match, EXECUTION_NOT_FOUND when none does
 */
export function resolveHandleReference<T>(
  reference: string,
  current: readonly T[],
  persisted: readonly T[],
  describe: (t: T) => HandleCandidate,
): HandleMatch<T> {
  const all = [...current, ...persisted];
  const exact = all.find((record) => describe(record).executionId === reference);
  if (exact !== undefined) return { kind: "exact", target: exact };

  const matches = new Map<string, HandleMatch<T>>();
  for (const record of current) {
    if (describe(record).label === reference)
      matches.set(describe(record).executionId, { kind: "label", target: record });
  }
  if (reference.length >= MIN_SUFFIX_LENGTH) {
    for (const record of all) {
      const id = describe(record).executionId;
      if (id.endsWith(reference) && !matches.has(id)) matches.set(id, { kind: "suffix", target: record });
    }
  }

  const found = [...matches.values()];
  if (found.length === 1) return found[0] as HandleMatch<T>;
  if (found.length > 1) {
    throw new DomainError("EXECUTION_AMBIGUOUS", `${reference} matches ${found.length} executions.`, {
      context: { candidates: found.map((match) => describe(match.target)) },
    });
  }
  throw new DomainError("EXECUTION_NOT_FOUND", `No execution matches ${reference}.`, {
    context: { candidates: nearMisses(reference, all, describe) },
  });
}

/**
 * The random part of an ID of the form exe-<instanceTag>-<random>; other IDs are used whole.
 *
 * @param executionId - Full ID or free text
 * @returns The text after the instance tag, or the input unchanged
 */
function randomPart(executionId: string): string {
  return /^exe-[0-9a-z]+-(.+)$/u.exec(executionId)?.[1] ?? executionId;
}

function nearMisses<T>(
  reference: string,
  records: readonly T[],
  describe: (t: T) => HandleCandidate,
): HandleCandidate[] {
  const wanted = randomPart(reference);
  // A reference that is no full ID may be a mistyped suffix: it is compared with the ends of IDs, one character
  // shorter to one longer than itself, so a dropped or doubled character still counts as one edit.
  const asSuffix = wanted === reference && reference.length >= MIN_SUFFIX_LENGTH;
  const scored = new Map<string, { candidate: HandleCandidate; distance: number }>();
  for (const record of records) {
    const candidate = describe(record);
    const part = randomPart(candidate.executionId);
    const ends =
      asSuffix && reference.length < part.length
        ? [-1, 0, 1].map((delta) => part.slice(-(reference.length + delta)))
        : [part];
    const distance = Math.min(
      ...ends.map((end) => editDistance(wanted, end)),
      candidate.label === null ? Infinity : editDistance(reference, candidate.label),
    );
    if (distance > NEAR_MISS_DISTANCE || scored.has(candidate.executionId)) continue;
    scored.set(candidate.executionId, { candidate, distance });
  }
  return [...scored.values()]
    .sort((a, b) => a.distance - b.distance || a.candidate.executionId.localeCompare(b.candidate.executionId))
    .slice(0, MAX_NEAR_MISSES)
    .map((entry) => entry.candidate);
}

/**
 * Levenshtein distance between two strings.
 *
 * @param a - First string
 * @param b - Second string
 * @returns The minimum number of single-character edits turning a into b
 */
export function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row.push(Math.min((previous[j] as number) + 1, (row[j - 1] as number) + 1, (previous[j - 1] as number) + cost));
    }
    previous = row;
  }
  return previous[b.length] as number;
}

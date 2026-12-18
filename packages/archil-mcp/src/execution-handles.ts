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
  /**
   * Null for an execution of this server instance; `adopted` or `peer` for a
   * registry record of an earlier or another live instance, whose output
   * this instance cannot read and whose command it cannot stop.
   */
  origin: "adopted" | "peer" | null;
}

/**
 * Recovery when a near miss is offered: the caller decides; the server never picks for it. The
 * warning not to restart the command stays with the default recovery, for a reference nothing
 * retained is close to.
 */
const NEAR_MISS_RECOVERY = "If that is the execution you meant, retry with its ID. Otherwise use list_processes.";
const NEAR_MISSES_RECOVERY =
  "If one of them is the execution you meant, retry with its ID. Otherwise use list_processes.";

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
  const near = nearMisses(reference, all, describe);
  const candidates = near.map((entry) => entry.candidate);
  const [first, second] = near;
  if (first === undefined)
    throw new DomainError("EXECUTION_NOT_FOUND", `No execution matches ${reference}.`, { context: { candidates } });
  if (second === undefined || second.distance > first.distance)
    throw new DomainError(
      "EXECUTION_NOT_FOUND",
      `No execution matches ${reference}; did you mean ${first.candidate.executionId} (${candidateFacts(first.candidate)})?`,
      {
        recovery: NEAR_MISS_RECOVERY,
        context: { candidates, suggestedExecutionId: first.candidate.executionId },
      },
    );
  const tied = near.filter((entry) => entry.distance === first.distance).map((entry) => entry.candidate);
  throw new DomainError(
    "EXECUTION_NOT_FOUND",
    `No execution matches ${reference}; did you mean one of ${tied.map((candidate) => `${candidate.executionId} (${candidateFacts(candidate)})`).join(", ")}?`,
    { recovery: NEAR_MISSES_RECOVERY, context: { candidates } },
  );
}

/**
 * The facts a near-miss suggestion shows of a candidate.
 *
 * @param candidate - A near miss
 * @returns Its label when set, its status, and whether another server instance ran it
 */
function candidateFacts(candidate: HandleCandidate): string {
  return [
    ...(candidate.label === null ? [] : [`"${candidate.label}"`]),
    candidate.status,
    ...(candidate.origin === null ? [] : ["run by another server instance"]),
  ].join(", ");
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

/**
 * The retained executions whose ID or label is within a small edit distance of a reference.
 *
 * @param reference - The reference that matched nothing
 * @param records - Every retained execution, of this instance and from the registry
 * @param describe - Projection of a record onto its handle fields
 * @returns At most {@link MAX_NEAR_MISSES} candidates with their distance, nearest first
 */
function nearMisses<T>(
  reference: string,
  records: readonly T[],
  describe: (t: T) => HandleCandidate,
): { candidate: HandleCandidate; distance: number }[] {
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
    .slice(0, MAX_NEAR_MISSES);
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

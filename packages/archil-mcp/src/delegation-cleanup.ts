/**
 * Host-side delegation cleanup fallback.
 *
 * The guest check-in and the provider's serverless teardown are the normal
 * release paths. This module is used only when those cannot run: it lists the
 * disk's delegations, selects the entries that belong to the execution and
 * are orphaned, revokes exactly those `(clientId, inodeId)` pairs, then lists
 * again to confirm they are gone. It never calls `revokeAllDelegations` and
 * never revokes an entry that is not orphaned.
 *
 * Selection is deliberately conservative. Recorded delegation IDs are matched
 * exactly. Without them, entries are matched by their resolved canonical
 * workspace path, excluding clients that existed before the execution started.
 * An orphaned entry whose path is unavailable is never guessed at: it leaves
 * cleanup unconfirmed instead.
 *
 * @summary Select and revoke orphaned checkout delegations without guessing
 */

import type { Delegation, DelegationBackend } from "./adapters/types.js";
import { delegationWorkspacePath } from "./checkout.js";
import { WORKSPACE_ROOT } from "./config.js";

export interface DelegationIdentifier {
  clientId: string;
  inodeId: number;
}

export interface DelegationSelectionInput {
  route: "serverless" | "dedicated";
  /** Canonical workspace paths requested by the execution. */
  checkoutPaths: readonly string[];
  /** Current provider delegation list. */
  delegations: readonly Delegation[];
  /** Exact delegation IDs recorded while the execution ran, when known. */
  recordedIds: readonly DelegationIdentifier[];
  /** Client IDs already present before the execution started. */
  baselineClientIds?: readonly string[];
  /** Treat active entries as other clients' (for a definitive failed start) instead of unresolved. */
  ignoreActive?: boolean;
  /**
   * Clients evidence ties to the execution: those of delegation IDs observed
   * while it held its checkout, plus {@link requesterClientId}. Their orphaned
   * entries are revoked; their active entries are held by the execution. With
   * any known, an active entry of another client at a requested path is a
   * later hold and does not block release.
   */
  ownedClientIds?: readonly string[];
  /**
   * The requester `ClientIdV1(…)` a definitive start failure named. Every
   * entry of this client is revoked, whatever its state, since its start failed.
   */
  requesterClientId?: string;
}

/** A delegation's lifecycle stage as Archil's listing reports it. */
export type DelegationState = "active" | "pending" | "orphaned";

/** One listed entry that keeps an execution's checkout from being released. */
export interface HeldDelegation {
  /** Canonical workspace path, or `inode <n> (path unresolved)` when Archil resolved none. */
  path: string;
  state: DelegationState;
  /** `execution` when evidence ties the entry's client to the execution; otherwise `unidentified`. */
  holder: "execution" | "unidentified";
}

export interface DelegationSelection {
  targets: DelegationIdentifier[];
  unresolved: string[];
  /** Entries still listed for the execution after the targets; empty means nothing blocks `released`. */
  held: HeldDelegation[];
}

export type DelegationReleaseInput = Omit<DelegationSelectionInput, "delegations">;

export interface DelegationReleaseResult {
  ok: boolean;
  detail: string;
  revoked: number;
}

function identifierKey(delegation: DelegationIdentifier): string {
  return `${delegation.clientId}\u0000${String(delegation.inodeId)}`;
}

/**
 * Decide which orphaned delegations may be revoked for one execution.
 *
 * @param input - Route, checked-out paths, provider delegations and ownership hints
 * @returns Exact `(clientId, inodeId)` targets that are safe to revoke, plus reasons cleanup cannot be confirmed
 */
export function selectOrphanedDelegations(input: DelegationSelectionInput): DelegationSelection {
  const targets = new Map<string, DelegationIdentifier>();
  const unresolved = new Set<string>();
  const addTarget = (delegation: Delegation): void => {
    targets.set(identifierKey(delegation), { clientId: delegation.clientId, inodeId: delegation.inodeId });
  };

  if (input.recordedIds.length > 0) {
    const byId = new Map(input.delegations.map((delegation) => [identifierKey(delegation), delegation]));
    for (const id of input.recordedIds) {
      const entry = byId.get(identifierKey(id));
      if (entry === undefined) continue;
      if (!entry.isOrphaned) {
        unresolved.add(`delegation ${id.clientId}/${String(id.inodeId)} is not orphaned yet`);
        continue;
      }
      addTarget(entry);
    }
    return { targets: [...targets.values()], unresolved: [...unresolved], held: [] };
  }

  const baseline = new Set(input.baselineClientIds ?? []);
  const ignoreActive = input.ignoreActive === true;
  const candidates = input.delegations.filter(
    (delegation) => !baseline.has(delegation.clientId) && (!ignoreActive || delegation.isOrphaned),
  );
  const requestedPaths = new Set(input.checkoutPaths);
  const matchedClients = new Set<string>();
  let matchedPathEntry = false;

  for (const entry of candidates) {
    if (entry.path === undefined) continue;
    const canonical = delegationWorkspacePath(entry.path);
    if (canonical === undefined || !requestedPaths.has(canonical)) continue;
    matchedPathEntry = true;
    if (!entry.isOrphaned) {
      unresolved.add(`delegation for ${canonical} is not orphaned yet`);
      continue;
    }
    addTarget(entry);
    matchedClients.add(entry.clientId);
  }

  if (input.route === "serverless" && !matchedPathEntry) {
    // A serverless checkout mount also delegates the disk root. If mount setup
    // failed before the requested path was delegated, the orphaned root entry
    // is the only delegation left by that client.
    for (const entry of candidates) {
      if (entry.path === undefined || !entry.isOrphaned) continue;
      if (delegationWorkspacePath(entry.path) !== WORKSPACE_ROOT) continue;
      if (matchedClients.has(entry.clientId)) continue;
      addTarget(entry);
      matchedClients.add(entry.clientId);
    }
  }

  // Sibling entries held by a matched client (such as the serverless root or a
  // pathless inode) belong to the same client and are handled together.
  for (const entry of candidates) {
    if (!matchedClients.has(entry.clientId)) continue;
    if (!entry.isOrphaned) {
      unresolved.add(`client ${entry.clientId} still has a delegation that is not orphaned`);
      continue;
    }
    addTarget(entry);
  }

  for (const entry of candidates) {
    if (entry.isOrphaned && entry.path === undefined && !matchedClients.has(entry.clientId)) {
      unresolved.add(
        `orphaned delegation ${entry.clientId}/${String(entry.inodeId)} has no resolved path and could not be matched safely`,
      );
    }
  }

  return { targets: [...targets.values()], unresolved: [...unresolved], held: [] };
}

/**
 * List delegations, revoke the selected orphaned targets and verify they are gone.
 *
 * @param backend - Host-side delegation backend
 * @param input - Selection inputs for this execution's delegations
 * @returns Whether cleanup is confirmed, a bounded detail and the number of revocations attempted successfully
 */
export async function releaseOrphanedDelegations(
  backend: DelegationBackend,
  input: DelegationReleaseInput,
): Promise<DelegationReleaseResult> {
  let current: Delegation[];
  try {
    current = await backend.list();
  } catch (error) {
    return { ok: false, detail: `listing delegations failed: ${errorDetail(error)}`, revoked: 0 };
  }
  const selection = selectOrphanedDelegations({ ...input, delegations: current });
  const revokeErrors = new Map<string, string>();
  let revoked = 0;
  for (const target of selection.targets) {
    try {
      await backend.revoke(target);
      revoked++;
    } catch (error) {
      revokeErrors.set(identifierKey(target), errorDetail(error));
    }
  }

  const failures = [...selection.unresolved];
  if (selection.targets.length > 0) {
    let after: Delegation[] | null = null;
    try {
      after = await backend.list();
    } catch (error) {
      failures.push(`verifying revocation failed: ${errorDetail(error)}`);
    }
    if (after !== null) {
      const remaining = new Set(after.map(identifierKey));
      for (const target of selection.targets) {
        if (!remaining.has(identifierKey(target))) continue;
        const reason = revokeErrors.get(identifierKey(target));
        failures.push(
          reason === undefined
            ? `delegation ${target.clientId}/${String(target.inodeId)} remained after revocation`
            : `revoking delegation ${target.clientId}/${String(target.inodeId)} failed: ${reason}`,
        );
      }
    }
  } else if (revokeErrors.size > 0) {
    for (const reason of revokeErrors.values()) failures.push(`revocation failed: ${reason}`);
  }

  if (failures.length > 0) return { ok: false, detail: failures.join("; "), revoked };
  return {
    ok: true,
    detail: revoked > 0 ? `released ${revoked} orphaned delegation(s)` : "no orphaned checkout delegations remain",
    revoked,
  };
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

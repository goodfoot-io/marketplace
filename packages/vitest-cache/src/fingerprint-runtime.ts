/**
 * Run the fingerprint backend in the host process: local inputs and installed closures.
 *
 * Measured fingerprint worker threads slowed fully reused runs and saved no consistent
 * time on cold ones, while costing startup, message handling, CPU and memory, so both
 * roles run in-process. Each role keeps its own phase-local state and admits one
 * command at a time, in order, as the workers did.
 *
 * @summary Run phase-affine local and installed-closure fingerprints in-process.
 */
import { writeFile } from 'node:fs/promises';
import inspector from 'node:inspector/promises';
import path from 'node:path';
import type { ToolchainIdentity } from './contract.ts';
import { type DigestRecord, DigestStore, type TreeSnapshot } from './digest-store.ts';
import { physicalPath } from './filesystem-batch.ts';
import { canonicalDigest, FingerprintPhase, inputsDigest } from './fingerprint.ts';
import { profileCount, profileSpan } from './profile.ts';
import { TreeIndex } from './tree-index.ts';

/** Profiling requested for this run; present only while `GOODFOOT_VITEST_PROFILE` was set at session creation. */
export type FingerprintProfiling = { cpuDirectory: string | null } | null;

/** Cumulative completed-phase counters from the digest backend. */
export type FingerprintStatistics = {
  filesRead: number;
  globs: number;
  executables: number;
  reused: number;
  computed: number;
  bytesRead: number;
  filesStatted: number;
  directoriesRead: number;
};
const statisticNames: (keyof FingerprintStatistics)[] = [
  'filesRead',
  'globs',
  'executables',
  'reused',
  'computed',
  'bytesRead',
  'filesStatted',
  'directoriesRead'
];

/** Local inputs, executables and execution description of one keyed file. */
export type LocalFingerprint = {
  inputs: Map<string, string>;
  inputDigest: string;
  execution: string;
  executables: string | null;
};

type Role = 'local' | 'closure';

/** One role's phases, plus the completed tree metadata and installed-tree records it keeps across phases. */
class RoleState {
  readonly phases = new Map<number, FingerprintPhase>();
  readonly snapshots = new Map<string, TreeSnapshot>();
  readonly fileDigests = new Map<string, DigestRecord>();
  readonly indexes = new Map<string, TreeIndex>();
  tail: Promise<void> = Promise.resolve();

  async phase(serial: number, root: string, folder: string | null): Promise<FingerprintPhase> {
    let phase = this.phases.get(serial);
    if (!phase) {
      let index: TreeIndex | null = null;
      if (folder !== null) {
        index = this.indexes.get(folder) ?? new TreeIndex(folder);
        this.indexes.set(folder, index);
      }
      phase = new FingerprintPhase(await physicalPath(root), {
        store: new DigestStore(folder, { treeSnapshots: this.snapshots, index, fileDigests: this.fileDigests })
      });
      this.phases.set(serial, phase);
    }
    return phase;
  }
}

/** Context-owned fingerprint backend, retained across serialized runs of one Vitest context. */
export class FingerprintRuntime {
  private readonly roles: Record<Role, RoleState> = { local: new RoleState(), closure: new RoleState() };
  // Roles each open phase has used; a release touches only those.
  private readonly used = new Map<number, Set<Role>>();
  private serial = 0;
  private closed = false;
  private readonly observations = FingerprintRuntime.emptyStatistics();
  private cpuSession: inspector.Session | null = null;
  readonly root: string;
  readonly folder: string | null;
  /** Profiling for the current run; set once at session creation and never derived from later environment changes. */
  profiling: FingerprintProfiling = null;

  /**
   * Bind filesystem jobs to one repository and stat-validated store.
   * @param root - Physical repository root.
   * @param folder - Owned persistent digest folder, or null for memory-only observations.
   */
  constructor(root: string, folder: string | null) {
    this.root = root;
    this.folder = folder;
  }

  private static emptyStatistics(): FingerprintStatistics {
    return {
      filesRead: 0,
      globs: 0,
      executables: 0,
      reused: 0,
      computed: 0,
      bytesRead: 0,
      filesStatted: 0,
      directoriesRead: 0
    };
  }

  // Admit one command at a time per role, in call order; a closed runtime starts no further commands.
  private admit<T>(role: Role, phase: number, operation: (state: RoleState) => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('fingerprint runtime is closed'));
    let roles = this.used.get(phase);
    if (!roles) {
      roles = new Set();
      this.used.set(phase, roles);
    }
    roles.add(role);
    const state = this.roles[role];
    const result = state.tail.then(async () => {
      if (this.closed) throw new Error('fingerprint runtime is closed');
      await this.startCpuProfile();
      return operation(state);
    });
    state.tail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private async startCpuProfile() {
    const directory = this.profiling?.cpuDirectory;
    if (!directory || this.cpuSession) return;
    const session = new inspector.Session();
    session.connect();
    this.cpuSession = session;
    await session.post('Profiler.enable');
    await session.post('Profiler.start');
  }

  private async stopCpuProfile(phase: number) {
    const session = this.cpuSession;
    const directory = this.profiling?.cpuDirectory;
    this.cpuSession = null;
    if (!session) return;
    try {
      const { profile } = await session.post('Profiler.stop');
      if (directory)
        await writeFile(
          path.join(directory, `fingerprint-${process.pid}-phase${phase}.cpuprofile`),
          JSON.stringify(profile),
          { mode: 0o600 }
        );
    } finally {
      session.disconnect();
    }
  }

  /**
   * Allocate a fresh phase identifier without sharing stat observations across phases.
   * @returns Phase identifier.
   */
  phase(): number {
    return ++this.serial;
  }

  /**
   * Hash a canonical description: the invocation, or a file's completed key components.
   * @param value - JSON-serializable description.
   * @returns SHA-256 of its JSON text.
   */
  digestJson(value: unknown): string {
    return canonicalDigest(value);
  }

  /**
   * Observe local leaves, executable bytes and the execution description of one keyed file.
   * @param phase - Fresh phase identifier.
   * @param files - Local graph leaves.
   * @param declarations - Canonical declared globs.
   * @param executables - Executable basenames resolved against the live environment.
   * @param execution - Canonical execution description.
   * @returns Input map and input, executable and execution component digests.
   * @throws Filesystem guards.
   */
  local(
    phase: number,
    files: string[],
    declarations: string[],
    executables: string[],
    execution: unknown
  ): Promise<LocalFingerprint> {
    return this.admit('local', phase, async (state) => {
      const observed = await state.phase(phase, this.root, this.folder);
      const inputs = await observed.inputDigests(files, declarations);
      return {
        inputs,
        inputDigest: inputsDigest(inputs, declarations),
        executables: executables.length ? await observed.executablesDigest(executables) : null,
        execution: canonicalDigest(execution)
      };
    });
  }

  /**
   * Fingerprint the installed closure with fresh phase guards and retained completed tree snapshots.
   * @param phase - Fresh phase identifier.
   * @param paths - Resolved external imported paths.
   * @param toolchain - Required installed package specifiers.
   * @param toolchainRoot - Project directory for package resolution.
   * @param identityMode - Whether immutable registry packages are fingerprinted by full tree bytes (`'content'`) or lockfile checksum (`'lockfile'`).
   * @returns Canonical installed closure component.
   * @throws Invalid installations or filesystem guards.
   */
  closure(
    phase: number,
    paths: string[],
    toolchain: string[],
    toolchainRoot: string,
    identityMode: ToolchainIdentity = 'content'
  ): Promise<string> {
    return this.admit('closure', phase, async (state) => {
      const observed = await state.phase(phase, this.root, this.folder);
      const index = observed.store.index;
      const packages = observed.packages();
      // Installation state is mostly filesystem work and the pack mostly parsing: overlap them.
      const [pack] = await Promise.all([index ? index.usePack(toolchainRoot) : null, packages.prepare()]);
      observed.store.activePack = pack;
      try {
        return await packages.closure(paths, toolchain, toolchainRoot, identityMode);
      } finally {
        observed.store.activePack = null;
      }
    });
  }

  /**
   * Release a phase's observations in the roles it used, after their earlier commands, and flush changed packs.
   * @param phase - Completed phase identifier.
   * @returns Logical local-file digest count for diagnostics.
   * @throws Pack write failures, after every used role has released.
   */
  async release(phase: number): Promise<number> {
    const roles = [...(this.used.get(phase) ?? [])];
    this.used.delete(phase);
    profileCount('fingerprint.releasedRoles', roles.length);
    const results = await Promise.allSettled(
      roles.map((role) => {
        const state = this.roles[role];
        const result = state.tail.then(async () => {
          const observed = state.phases.get(phase);
          state.phases.delete(phase);
          // Packs record only verified records; a pack write failure fails the release like a record write would.
          const index = observed?.store.index;
          if (index) await profileSpan('pack.flush', () => index.flush());
          return observed?.stats ?? null;
        });
        state.tail = result.then(
          () => undefined,
          () => undefined
        );
        return result;
      })
    );
    try {
      await this.stopCpuProfile(phase);
    } catch {
      // A diagnostic profile that cannot be written never fails a run.
    }
    const statistics = FingerprintRuntime.emptyStatistics();
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      if (!result.value) continue;
      for (const name of statisticNames) statistics[name] += result.value[name];
    }
    for (const name of statisticNames) this.observations[name] += statistics[name];
    return statistics.filesRead;
  }

  /**
   * Whether a serialized runner invocation can retain this runtime.
   * @returns Whether it is still open.
   */
  get reusable(): boolean {
    return !this.closed;
  }

  /** Clear diagnostic totals for a fresh serialized run; phase observations are released separately. */
  resetStatistics(): void {
    for (const name of statisticNames) this.observations[name] = 0;
  }

  /**
   * Counters accumulated only after complete phase release.
   * @returns Independent completed-phase statistics, including fresh physical observations and byte reads.
   */
  get stats(): FingerprintStatistics {
    return { ...this.observations };
  }

  /**
   * Refuse new commands, reject queued ones and wait for started ones, before the host publishes results.
   * @returns Completion of every started command.
   */
  async dispose(): Promise<void> {
    this.closed = true;
    await Promise.all(Object.values(this.roles).map((state) => state.tail));
    try {
      await this.stopCpuProfile(this.serial);
    } catch {
      // A diagnostic profile that cannot be written never fails a run.
    }
  }

  /**
   * Discard a superseded runtime without positive publication.
   * @returns Completion of every started command.
   */
  retire(): Promise<void> {
    return this.dispose();
  }
}

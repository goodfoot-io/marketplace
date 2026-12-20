/**
 * Verify fingerprinting performance optimizations: skipping redundant pre-setup,
 * cross-phase in-process stat-validated file digest reuse, and lockfile toolchainIdentity.
 *
 * @summary Verify pre-setup skipping, in-process file digest reuse and lockfile toolchainIdentity.
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { validateContract } from '../src/contract.ts';
import { type DigestRecord, DigestStore } from '../src/digest-store.ts';
import { createPackagePhase } from '../src/package-closure.ts';

describe('fingerprint optimizations', () => {
  test('validateContract accepts content and lockfile toolchainIdentity and rejects invalid values', () => {
    expect(validateContract({ toolchainIdentity: 'content' })).toEqual({ toolchainIdentity: 'content' });
    expect(validateContract({ toolchainIdentity: 'lockfile' })).toEqual({ toolchainIdentity: 'lockfile' });
    expect(() => validateContract({ toolchainIdentity: 'fast' })).toThrow(/toolchainIdentity/);
  });

  test('DigestStore reuses in-process stat-validated file digests across phases without disk reads', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'vitest-cache-file-memo-'));
    try {
      const file = path.join(dir, 'input.txt');
      writeFileSync(file, 'hello world');
      // Age the file past the 2-second racy window so the recorded digest is reusable.
      const past = new Date(Date.now() - 10_000);
      utimesSync(file, past, past);

      const shared = new Map<string, DigestRecord>();
      const phase1 = new DigestStore(null, { fileDigests: shared });
      const first = await phase1.fileDigest(file);
      expect(phase1.stats.computed).toBe(1);
      expect(phase1.stats.reused).toBe(0);
      expect(shared.size).toBe(1);
      // Advance recordedAtNs past the 2-second racy window (since kernel ctime is now).
      for (const [k, rec] of shared) {
        shared.set(k, { ...rec, recordedAtNs: String(BigInt(rec.recordedAtNs) + 5_000_000_000n) });
      }

      // Phase 2 shares the in-process map and reuses the digest after fresh lstat verification.
      const phase2 = new DigestStore(null, { fileDigests: shared });
      const second = await phase2.fileDigest(file);
      expect(second).toBe(first);
      expect(phase2.stats.computed).toBe(0);
      expect(phase2.stats.reused).toBe(1);
      expect(phase2.stats.bytesRead).toBe(0);

      // Mutating the file invalidates the in-process memo immediately.
      writeFileSync(file, 'hello updated world');
      const phase3 = new DigestStore(null, { fileDigests: shared });
      const third = await phase3.fileDigest(file);
      expect(third).not.toBe(first);
      expect(phase3.stats.computed).toBe(1);
      expect(phase3.stats.reused).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('toolchainIdentity lockfile skips tree-hashing immutable checksummed packages while hashing workspace packages', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'vitest-cache-lockfile-id-'));
    try {
      const nm = path.join(dir, 'node_modules');
      const regPkg = path.join(nm, 'big-bin');
      const wsPkg = path.join(nm, 'local-lib');
      mkdirSync(regPkg, { recursive: true });
      mkdirSync(wsPkg, { recursive: true });

      writeFileSync(path.join(regPkg, 'package.json'), JSON.stringify({ name: 'big-bin', version: '1.0.0' }));
      writeFileSync(path.join(regPkg, 'payload.bin'), Buffer.alloc(64 * 1024, 0x42));
      writeFileSync(path.join(wsPkg, 'package.json'), JSON.stringify({ name: 'local-lib', version: '0.0.0' }));
      writeFileSync(path.join(wsPkg, 'index.js'), 'export const x = 1;\n');

      writeFileSync(
        path.join(dir, 'yarn.lock'),
        [
          '__metadata:',
          '  version: 8',
          '',
          '"big-bin@npm:^1.0.0":',
          '  version: 1.0.0',
          '  resolution: "big-bin@npm:1.0.0"',
          '  checksum: 10c0/abcdef1234567890',
          '  languageName: node',
          '  linkType: hard',
          '',
          '"local-lib@workspace:packages/local-lib":',
          '  version: 0.0.0-use.local',
          '  resolution: "local-lib@workspace:packages/local-lib"',
          '  languageName: unknown',
          '  linkType: soft',
          ''
        ].join('\n')
      );
      writeFileSync(
        path.join(nm, '.yarn-state.yml'),
        [
          '__metadata:',
          '  version: 1',
          '',
          '"big-bin@npm:1.0.0":',
          '  locations:',
          '    - "node_modules/big-bin"',
          '',
          '"local-lib@workspace:packages/local-lib":',
          '  locations:',
          '    - "node_modules/local-lib"',
          ''
        ].join('\n')
      );

      const lockStore = new DigestStore(null);
      const lockPhase = createPackagePhase(dir, lockStore);
      const lockDigest = await lockPhase.closure([], ['big-bin'], dir, 'lockfile');
      // Immutable registry package payload was NOT read from disk!
      expect(lockStore.stats.bytesRead).toBe(0);

      const contentStore = new DigestStore(null);
      const contentPhase = createPackagePhase(dir, contentStore);
      const contentDigest = await contentPhase.closure([], ['big-bin'], dir, 'content');
      // Content mode hashes the full 64 KiB payload and produces a distinct key.
      expect(contentStore.stats.bytesRead).toBeGreaterThanOrEqual(64 * 1024);
      expect(lockDigest).not.toBe(contentDigest);

      // Workspace packages are still content-hashed even in lockfile mode.
      const wsStore = new DigestStore(null);
      const wsPhase = createPackagePhase(dir, wsStore);
      const wsBefore = await wsPhase.closure([path.join(wsPkg, 'index.js')], [], dir, 'lockfile');
      expect(wsStore.stats.bytesRead).toBeGreaterThan(0);

      writeFileSync(path.join(wsPkg, 'index.js'), 'export const x = 2;\n');
      const wsStore2 = new DigestStore(null);
      const wsPhase2 = createPackagePhase(dir, wsStore2);
      const wsAfter = await wsPhase2.closure([path.join(wsPkg, 'index.js')], [], dir, 'lockfile');
      expect(wsAfter).not.toBe(wsBefore);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

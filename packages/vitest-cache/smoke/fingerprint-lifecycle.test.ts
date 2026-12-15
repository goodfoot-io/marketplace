/**
 * Exercise the in-process fingerprint runtime's filesystem limits and large-file hashing with real I/O.
 * @summary Verify shared metadata and descriptor limits, drain on close and hash parity under load.
 */

import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, test } from 'vitest';
import {
  filesystemBatchSize,
  filesystemMetadata,
  filesystemStreamLimit,
  filesystemUsage,
  withFilesystemStream
} from '../src/filesystem-batch.ts';
import { FingerprintRuntime } from '../src/fingerprint-runtime.ts';
import { integrationTestTimeout, runScript } from '../test/child-process.ts';

const roots: string[] = [];
const runtimes: FingerprintRuntime[] = [];
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'vc-'));
  roots.push(root);
  return root;
}
function installed(root: string, size: number) {
  const directory = path.join(root, 'node_modules/tool');
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, 'package.json'), '{"name":"tool","version":"1.0.0"}');
  const descriptor = openSync(path.join(directory, 'large'), 'w');
  try {
    ftruncateSync(descriptor, size);
  } finally {
    closeSync(descriptor);
  }
  writeFileSync(
    path.join(root, 'node_modules/.yarn-state.yml'),
    '"tool@npm:1.0.0":\n  locations:\n    - "node_modules/tool"\n'
  );
  writeFileSync(path.join(root, 'yarn.lock'), '"tool@npm:1.0.0":\n  resolution: "tool@npm:1.0.0"\n');
}
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test('host and fingerprint work share the metadata and descriptor limits, and close drains started work', {
  timeout: integrationTestTimeout
}, async () => {
  const root = fixture();
  installed(root, 64 * 1024 * 1024);
  const metadataHeld: (() => void)[] = [];
  const streamsHeld: (() => void)[] = [];
  const host = [
    ...Array.from({ length: filesystemBatchSize }, () =>
      filesystemMetadata(async () => {
        await lstat(path.join(root, 'node_modules/tool/large'));
        await new Promise<void>((resolve) => {
          metadataHeld.push(resolve);
        });
      })
    ),
    ...Array.from({ length: filesystemStreamLimit - 1 }, () =>
      withFilesystemStream(async () => {
        const handle = await open(path.join(root, 'node_modules/tool/large'), 'r');
        try {
          await handle.read(Buffer.alloc(4096), 0, 4096, 0);
          await new Promise<void>((resolve) => {
            streamsHeld.push(resolve);
          });
        } finally {
          await handle.close();
        }
      })
    )
  ];
  const runtime = new FingerprintRuntime(root, null);
  runtimes.push(runtime);
  const started = runtime.closure(runtime.phase(), [], ['tool'], root);
  const queued = runtime.closure(runtime.phase(), [], ['tool'], root);
  const settled = Promise.allSettled([started, queued]);
  let maximumMetadata = 0;
  let maximumStreams = 0;
  let observedStream = false;
  let blockedWhileHeld = false;
  const deadline = Date.now() + 45000;
  try {
    while (!observedStream && Date.now() < deadline) {
      const usage = filesystemUsage();
      maximumMetadata = Math.max(maximumMetadata, usage.metadata);
      maximumStreams = Math.max(maximumStreams, usage.streams);
      // Release host metadata only after proving the closure waits on the same limit.
      if (metadataHeld.length === filesystemBatchSize && streamsHeld.length === filesystemStreamLimit - 1) {
        await setImmediate();
        blockedWhileHeld = filesystemUsage().metadata === filesystemBatchSize;
        for (const release of metadataHeld.splice(0)) release();
      }
      // The closure's large-file hash takes the last descriptor slot.
      observedStream = streamsHeld.length === filesystemStreamLimit - 1 && usage.streams === filesystemStreamLimit;
      await setImmediate();
    }
    expect(blockedWhileHeld).toBe(true);
    expect(observedStream).toBe(true);
    expect(maximumMetadata).toBe(filesystemBatchSize);
    expect(maximumStreams).toBe(filesystemStreamLimit);
    // Close lets the started command finish and rejects the queued one.
    await runtime.dispose();
    const [first, second] = await settled;
    expect(first?.status).toBe('fulfilled');
    expect(second?.status).toBe('rejected');
  } finally {
    for (const release of [...metadataHeld.splice(0), ...streamsHeld.splice(0)]) release();
    await Promise.all(host);
  }
  expect(filesystemUsage()).toEqual({ metadata: 0, streams: 0 });
});

test('large-file hashing matches a direct phase and keeps the event loop running', async () => {
  const root = fixture();
  installed(root, 64 * 1024 * 1024);
  const runtimeSource = new URL('../src/fingerprint-runtime.ts', import.meta.url).href;
  const originalSource = new URL('../src/fingerprint.ts', import.meta.url).href;
  const storeSource = new URL('../src/digest-store.ts', import.meta.url).href;
  const measurement: { equal: boolean; beats: number } = JSON.parse(
    await runScript(`
    import { FingerprintRuntime } from ${JSON.stringify(runtimeSource)};
    import { FingerprintPhase } from ${JSON.stringify(originalSource)};
    import { DigestStore } from ${JSON.stringify(storeSource)};
    const root = ${JSON.stringify(root)};
    const files = ['node_modules/tool/large'];
    const direct = await new FingerprintPhase(root, {store:new DigestStore(null)}).graphDigest(files);
    const runtime = new FingerprintRuntime(root, null);
    let beats = 0;
    const timer = setInterval(() => { beats++; }, 1);
    smokeCheckpoint('runtime hash');
    const phase = runtime.phase();
    const digest = (await runtime.local(phase, files, [], [], {})).inputDigest;
    clearInterval(timer);
    await runtime.release(phase);
    await runtime.dispose();
    console.log(JSON.stringify({equal:direct===digest, beats}));
  `)
  );
  expect(measurement.equal).toBe(true);
  // Streamed hashing yields between 1 MiB reads, so timers keep firing while a 64 MiB file hashes.
  expect(measurement.beats).toBeGreaterThan(0);
});

/**
 * From the repository root:
 * node packages/vitest-cache/scripts/benchmark.ts --package <path> --runs 5 --output /tmp/fingerprints.json
 * node packages/vitest-cache/scripts/benchmark.ts --mode fresh --package <path> --runs 10 [--cacheable-only]
 *
 * `--mode forced` (default) measures two real cache phases after warmup, without
 * running tests or global setup, for the first two test files of the package at
 * --package (relative to --root). --profile writes a CPU profile for the
 * measured repetitions.
 *
 * `--mode fresh` seeds a private cache through one normal run, then measures
 * fully reused runs, each in a new Vitest CLI process with the same selection,
 * installation, cache path and keyed environment. It asserts the reused,
 * executed and uncacheable file counts, and reports CLI wall time, startup to
 * the first cache callback and summed cache-callback wall time separately,
 * using the `GOODFOOT_VITEST_PROFILE` output. `--cacheable-only` selects only
 * the files the package's `vitest.cache.json` lists; `--files` selects others.
 * @summary Measure cache work in-process (forced) or across fresh fully reused CLI processes (fresh).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import inspector from 'node:inspector/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    mode: { type: 'string', default: 'forced' },
    root: { type: 'string', default: process.cwd() },
    package: { type: 'string' },
    config: { type: 'string' },
    runs: { type: 'string', default: '5' },
    output: { type: 'string' },
    profile: { type: 'string' },
    'cacheable-only': { type: 'boolean', default: false },
    files: { type: 'string', multiple: true }
  }
});
assert(values.package, '--package is required');
assert(values.mode === 'forced' || values.mode === 'fresh', '--mode must be forced or fresh');
const runs = Number(values.runs);
assert(Number.isInteger(runs) && runs > 0, '--runs must be a positive integer');
const root = fs.realpathSync(values.root);
const packageRoot = path.join(root, values.package);

function median(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function describe(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (fraction: number) => sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)] ?? 0;
  const round = (value: number) => Math.round(value * 10) / 10;
  return {
    median: round(median(sorted)),
    p95: round(at(0.95)),
    min: round(sorted[0] ?? 0),
    max: round(sorted.at(-1) ?? 0)
  };
}

if (values.mode === 'forced') await forced();
else await fresh();

async function forced() {
  const { createVitest } = await import('vitest/node');
  const { ContentCacheReporter, ContentCacheSequencer } = await import('../src/index.ts');
  const { pendingTestFiles } = await import('../src/plan.ts');
  const configNames = [
    'vitest.config.ts',
    'vitest.config.mts',
    'vitest.config.cts',
    'vitest.config.js',
    'vitest.config.mjs',
    'vitest.config.cjs'
  ];
  const configCandidates = values.config
    ? [path.resolve(packageRoot, values.config)]
    : configNames.map((name) => path.join(packageRoot, name)).filter((candidate) => fs.existsSync(candidate));
  assert.equal(configCandidates.length, 1, 'provide --config when no unique Vitest configuration exists');
  const configPath = configCandidates[0];
  assert(configPath && fs.statSync(configPath).isFile(), 'Vitest configuration must be a file');
  const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vitest-fingerprint-benchmark-'));
  process.env.GOODFOOT_VITEST_CACHE_DIR = cacheRoot;
  process.env.GOODFOOT_VITEST_FORCE = '1';
  process.argv = [process.execPath, 'vitest', 'run'];
  const profilePath = values.profile;
  let ctx: Awaited<ReturnType<typeof createVitest>> | undefined;
  let profiler: inspector.Session | undefined;
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args) => {
    warnings.push(args.join(' '));
    warn(...args);
  };
  try {
    ctx = await createVitest('test', {
      root: packageRoot,
      config: configPath,
      watch: false
    });
    const specifications = await ctx.globTestSpecifications();
    const selected = specifications.sort((a, b) => a.moduleId.localeCompare(b.moduleId)).slice(0, 2);
    assert(selected.length > 0, 'benchmark test files must exist');
    const vitest = ctx;
    const reporter = new ContentCacheReporter();
    // Vite bundles the config's reporter class separately. Use this module's
    // instance for both the eligibility check and the benchmark callbacks.
    ctx.config.reporters = [reporter];
    reporter.onInit(ctx);
    const sequencer = new ContentCacheSequencer(ctx);
    const measure = async () => {
      const started = performance.now();
      await reporter.onTestRunStart(selected);
      assert.deepEqual(
        pendingTestFiles(vitest.getRootProject()),
        selected.map((specification) => specification.moduleId),
        'cache planning must fingerprint every selected file'
      );
      const pending = await sequencer.sort(selected);
      assert.equal(pending.length, selected.length, 'forced fingerprinting must retain every selected file');
      assert.deepEqual(warnings, [], 'every selected file must be cacheable without warnings');
      return performance.now() - started;
    };
    const warmupMs = await measure();
    if (profilePath) {
      profiler = new inspector.Session();
      profiler.connect();
      await profiler.post('Profiler.enable');
      await profiler.post('Profiler.start');
    }
    const samplesMs = [];
    for (let index = 0; index < runs; index++) samplesMs.push(await measure());
    if (profiler && profilePath) {
      const { profile } = await profiler.post('Profiler.stop');
      fs.writeFileSync(profilePath, JSON.stringify(profile));
    }
    const sorted = [...samplesMs].sort((a, b) => a - b);
    const result = {
      mode: 'forced',
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      root,
      package: values.package,
      files: selected.map((specification) => path.relative(root, specification.moduleId)),
      phasesPerRun: 2,
      warmupMs,
      samplesMs,
      medianMs: median(samplesMs),
      minMs: sorted[0],
      maxMs: sorted.at(-1)
    };
    if (values.output) fs.writeFileSync(values.output, `${JSON.stringify(result, null, 2)}\n`);
    console.log(JSON.stringify(result));
  } finally {
    profiler?.disconnect();
    if (ctx) await ctx.close();
    console.warn = warn;
    fs.rmSync(cacheRoot, { recursive: true, force: true });
  }
}

type Profiled = {
  pid: number;
  outcome: Record<string, number | null>;
  resources: { processCpuMs: number; peakRssKb: number; eventLoopDelayMs: { p99: number; max: number } };
  spans: Record<string, { count: number; totalMs: number; maxMs: number; mode: string }>;
  counters: Record<string, number>;
  marks: Record<string, number>;
};

async function fresh() {
  const require = createRequire(path.join(packageRoot, 'package.json'));
  const cli = path.join(path.dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
  let selection = values.files ?? [];
  if (values['cacheable-only']) {
    const contract = JSON.parse(fs.readFileSync(path.join(packageRoot, 'vitest.cache.json'), 'utf8'));
    assert(!contract.fallback, '--cacheable-only needs a contract that lists files and declares no fallback');
    // Contract paths are repository-relative; Vitest filters resolve from the package root.
    selection = Object.keys(contract.files ?? {})
      .sort()
      .map((file) => path.join(root, file));
    assert(selection.length > 0, 'the cache contract lists no files');
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vitest-cache-fresh-benchmark-'));
  const cacheDirectory = path.join(scratch, 'cache');
  const profileFile = path.join(scratch, 'profile.jsonl');
  fs.mkdirSync(cacheDirectory, { mode: 0o700 });
  // The same environment for every run: profile and cache variables are outside result keys.
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    GOODFOOT_VITEST_CACHE_DIR: cacheDirectory,
    GOODFOOT_VITEST_PROFILE: profileFile
  };
  delete environment.GOODFOOT_VITEST_FORCE;
  delete environment.GOODFOOT_VITEST_PROFILE_CPU;
  const summary = /vitest cache: (\d+) file\(s\), (\d+) passing test\(s\) reused; (\d+) file\(s\) executed[^\n]*/;
  const uncacheableCount = /; (\d+) uncacheable file\(s\) executed/;

  const run = (label: string) =>
    new Promise<{ wallMs: number; reused: number; executed: number; uncacheable: number; profile: Profiled }>(
      (resolve, reject) => {
        const started = performance.now();
        const child = spawn(process.execPath, [cli, 'run', ...selection], {
          cwd: packageRoot,
          env: environment,
          stdio: ['ignore', 'pipe', 'pipe']
        });
        let output = '';
        child.stdout.on('data', (chunk) => {
          output += chunk;
        });
        child.stderr.on('data', (chunk) => {
          output += chunk;
        });
        child.on('error', reject);
        child.on('close', (code) => {
          const wallMs = performance.now() - started;
          const matched = summary.exec(output);
          if (code !== 0 || !matched) {
            reject(new Error(`${label} failed (exit ${code}):\n${output.slice(-4000)}`));
            return;
          }
          // Nested Vitest runs inside tests inherit the variable; keep only this child's line.
          const lines = fs.existsSync(profileFile) ? fs.readFileSync(profileFile, 'utf8').trim().split('\n') : [];
          const profile = lines
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Profiled)
            .filter((entry) => entry.pid === child.pid)
            .at(-1);
          if (!profile) {
            reject(new Error(`${label} wrote no profile line`));
            return;
          }
          resolve({
            wallMs,
            reused: Number(matched[1]),
            executed: Number(matched[3]),
            uncacheable: Number(uncacheableCount.exec(matched[0])?.[1] ?? 0),
            profile
          });
        });
      }
    );

  try {
    const seed = await run('seed run');
    assert.equal(seed.reused, 0, 'the seed run must start from an empty cache');
    assert(seed.executed > 0, 'the seed run must execute and publish at least one cacheable file');
    if (values['cacheable-only']) {
      assert.equal(seed.uncacheable, 0, 'cacheable-only selection must contain no uncacheable files');
      assert.equal(seed.executed, selection.length, 'every listed file must execute in the seed run');
    }
    type Measured = {
      cliWallMs: number;
      startupToFirstCallbackMs: number;
      cacheCallbacksMs: number;
      fingerprintMs: number;
      processCpuMs: number;
      peakRssKb: number;
      eventLoopDelayP99Ms: number;
      spans: Record<string, number>;
      counters: Record<string, number>;
    };
    // An input that changes while a file runs leaves that file unrecorded; reseed until a run executes nothing.
    let settled = await run('seed check run');
    for (let attempt = 0; settled.executed > 0 && attempt < 3; attempt++) settled = await run('reseed run');
    assert.equal(settled.executed, 0, 'seeding did not converge: inputs keep changing during runs');
    const expectedReused = settled.reused;
    const measured: Measured[] = [];
    for (let index = 0; index < runs; index++) {
      const result = await run(`measured run ${index + 1}`);
      assert.equal(result.reused, expectedReused, 'every seeded file must be reused');
      assert.equal(result.executed, 0, 'no cacheable file may execute in a fully reused run');
      assert.equal(result.uncacheable, seed.uncacheable, 'uncacheable files must stay the same');
      const spans = result.profile.spans;
      const callbacks = Object.entries(spans)
        .filter(([name]) => name.startsWith('callback.'))
        .reduce((total, [, span]) => total + span.totalMs, 0);
      measured.push({
        cliWallMs: result.wallMs,
        startupToFirstCallbackMs: result.profile.marks['callback.first'] ?? Number.NaN,
        cacheCallbacksMs: callbacks,
        fingerprintMs: result.profile.outcome.fingerprintMs ?? Number.NaN,
        processCpuMs: result.profile.resources.processCpuMs,
        peakRssKb: result.profile.resources.peakRssKb,
        eventLoopDelayP99Ms: result.profile.resources.eventLoopDelayMs.p99,
        spans: Object.fromEntries(Object.entries(spans).map(([name, span]) => [name, span.totalMs])),
        counters: result.profile.counters
      });
    }
    const metric = (name: Exclude<keyof Measured, 'spans' | 'counters'>) =>
      describe(measured.map((entry) => entry[name]));
    const spanNames = [...new Set(measured.flatMap((entry) => Object.keys(entry.spans)))].sort();
    const result = {
      mode: 'fresh',
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      loadAverage: os.loadavg(),
      package: values.package,
      selection: values['cacheable-only'] ? 'cacheable-only' : selection.length ? 'files' : 'all',
      runs,
      reused: expectedReused,
      uncacheable: seed.uncacheable,
      // The seed run starts from an empty cache and executes the tests, so only its cache work is comparable.
      seed: {
        cliWallMs: seed.wallMs,
        fingerprintMs: seed.profile.outcome.fingerprintMs ?? Number.NaN,
        processCpuMs: seed.profile.resources.processCpuMs,
        peakRssKb: seed.profile.resources.peakRssKb,
        closureCommandMs: seed.profile.spans['pre-setup.closure']?.totalMs ?? 0,
        counters: seed.profile.counters
      },
      metrics: {
        cliWallMs: metric('cliWallMs'),
        startupToFirstCallbackMs: metric('startupToFirstCallbackMs'),
        cacheCallbacksMs: metric('cacheCallbacksMs'),
        fingerprintMs: metric('fingerprintMs'),
        processCpuMs: metric('processCpuMs'),
        peakRssKb: metric('peakRssKb'),
        eventLoopDelayP99Ms: metric('eventLoopDelayP99Ms')
      },
      spanMedianMs: Object.fromEntries(
        spanNames.map((name) => [name, describe(measured.map((entry) => entry.spans[name] ?? 0)).median])
      ),
      counters: measured.at(-1)?.counters ?? {},
      raw: measured.map(({ spans: _spans, counters: _counters, ...entry }) => entry)
    };
    if (values.output) fs.writeFileSync(values.output, `${JSON.stringify(result, null, 2)}\n`);
    console.log(JSON.stringify(result));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

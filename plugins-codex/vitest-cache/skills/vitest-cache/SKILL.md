---
name: vitest-cache
description: "Configure and troubleshoot @goodfoot/vitest-cache: input
  contracts, reuse/invalidation and test diagnostics. Use for Vitest result
  caching and output policy."
---

# Vitest result caching

## Integrate

1. Inspect config, scripts, setup, executed APIs and transitive initialization. Read [Cache contracts](references/cache-contracts.md); preserve pools, projects, setup, isolation, plugins, selectors and reporters.
2. Require Git, Linux/macOS, a C11 compiler, enabled install scripts, Node 24+, manifest-compatible Vitest/Vite peers, and Yarn `node-modules` with root `node_modules/.yarn-state.yml`.
3. Install the devDependency (`workspace:*` locally). Build before workspace checks; published exports are ESM. Resolve peer warnings; rebuild affected artifacts. Wrap config once, preserving projects/factories.

```ts
import { defineConfig } from 'vitest/config';
import { loadCacheContract, withTestOutput } from '@goodfoot/vitest-cache/policy';

export default withTestOutput(
  defineConfig({ test: { include: ['test/**/*.test.ts'] } }),
  loadCacheContract(new URL('./vitest.cache.json', import.meta.url))
);
```

Use Git-root-relative paths in `vitest.cache.json`. For partial adoption declare reviewed `files` without `fallback`; allow `fallback: []` after auditing all unlisted files. Use `{ uncached: 'reason' }` for uncontrolled suites; verify full execution. Await asynchronous loaders/object configs before reading fields.

Set workdir per exec or use `yarn workspace <name>`. Typecheck tests/config/UI; preserve build roots. Fix types without casts; review unsafe lint fixes. Check generated ignores from package cwd; `yarn exec <tool>` bypasses script aliases.

## Verify

Read [Output policy](references/output-policy.md); assert diagnostics exactly. Keep timing/CPU/RSS stress in explicit uncached smoke suites. Bound correctness subprocess sequences below outer deadlines; terminate owned groups, await direct-child close and distinguish transport failures from application exits. Verify stable selection, environment (`TMPDIR` included) and installation:

1. Verify cold execution and positive warm reporter counts; list metadata can undercount.
2. Mutate a declared input or imported source. Require consumer execution; eligible nonconsumers reuse, otherwise report N/A. Restore source/artifacts; do not invent fixtures.
3. Require failing assertions to execute nonzero twice; restore and rebuild.

An all-hit run can print `No test files found, exiting with code 0`; require positive reuse counts. Report executed plus reused coverage.

`GOODFOOT_VITEST_FORCE=1` executes and may publish; `DISABLE_TEST_CACHE=true` neither reuses nor publishes. `GOODFOOT_TEST_VERBOSE=1` exposes logs and disables reuse/publication/native capture; only unset, empty, `0`, `1` are accepted. Exclude watch, coverage, snapshot updates, inspector, browser/UI, typecheck and custom reporters from reuse expectations.

## Diagnose

- `new`, `unrecorded`, `forced`: absent pass, revoked record, requested execution.
- `invocation`, `execution`, `inputs`, `packages`, `executables`: compare config/CLI/environment, selection/pool/isolation/resolved worker env, graphs/declarations, installed bytes/root+member modes/edges, executable bytes.
- Intentional unlisted files execute uncached. Repair unresolved imports, missing inputs or package-location ambiguity; never mask them with empty import domains, broad globs or renamed cache directories.
- Profile cold with fresh `GOODFOOT_VITEST_CACHE_DIR` and `new` misses; preserve warm env. Use `GOODFOOT_VITEST_PROFILE` and `scripts/benchmark.ts --mode fresh`; alternate matched runs; compare process CPU, event-loop delay, timer gaps, startup, queue/service time and CPU pressure. Collect stats after phase release; backend zero bytes excludes graph/record reads. FORCE leaves digests warm.
- Global setup uses `setupNeeded(project, predicate?)` from `@goodfoot/vitest-cache/plan`; unknown plans require setup.
- Optional third argument `loadTestSequence(new URL('./vitest.sequence.json', import.meta.url))` declares repository-relative paths, heaviest first; scheduling only.

Preserve the shared module-cache directory keyed by installation state. Fix disagreeing install metadata; never split it by checkout or process.

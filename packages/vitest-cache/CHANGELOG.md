# @goodfoot/vitest-cache npm package changelog

## 1.4.0
- Added support for `!` exclusion patterns in declared input globs, so you can omit matching files from the inputs that determine cache validity

## 1.2.1
- Fixed input tracking for projects built with Rolldown: the oxc runtime helpers that Rolldown embeds are now treated as toolchain inputs, not as project source files, so cache keys stay accurate

## 1.2.1
- Test files that import oxc's runtime helpers, such as the `usingCtx` helper Rolldown injects when it lowers `using` declarations, are now cacheable. Rolldown serves these helpers from its native binding as `\0@oxc-project+runtime@<version>/helpers/...`, which was rejected as an untracked virtual dependency; their bytes are covered by the `vite` toolchain closure (vite → rolldown → its platform binding), so they are now treated as toolchain inputs. In agent-origin's web unit suite this made 75 of 77 uncacheable files reusable, and an incremental `test:unit` on 32 vCPUs went from 321 s to 75 s

## 1.2.0
- Fixed missed inputs that could let a stale result be reused: Vite import specifiers are re-resolved each run, global setup changes are seen after setup, and files loaded through `createRequire` are tracked.
- Improved run time and memory use: fingerprinting runs in the Vitest process instead of worker threads, cutting wall time and CPU for fully reused runs.
- Improved session start and fully reused runs by reading cached records in batches and reusing the host graph across passes and processes.
- Changed the default cache location to `$TMPDIR/goodfoot-vitest-cache/`; set `GOODFOOT_VITEST_CACHE_DIR` to move it, for example to persistent storage.
- Removed the per-package execution lock and the `flock` requirement, so concurrent runs of a package are no longer serialized. Interference between concurrent runs is now a documented risk.
- Result keys now record the cache location, so existing records miss once after upgrading.
- Added opt-in profiling with `GOODFOOT_VITEST_PROFILE` and `GOODFOOT_VITEST_PROFILE_CPU`.

## 1.2.0

- Added `GOODFOOT_VITEST_CACHE_DIR` to move the result and digest cache from its default under `$TMPDIR/goodfoot-vitest-cache/`, for example to persistent storage.
- Removed the per-package `flock` execution lock, and with it the `flock` requirement. Concurrent runs of a package are no longer serialized; interference between them is an accepted risk (see README, Concurrent runs).
- Result keys now record the cache location, `GOODFOOT_VITEST_CACHE_DIR` or else `TMPDIR`, so existing records miss once after upgrading.
- Added opt-in profiling: `GOODFOOT_VITEST_PROFILE=<absolute file>` appends one line of aggregate timings and counts per run, and `GOODFOOT_VITEST_PROFILE_CPU=<absolute directory>` adds a CPU profile of the Vitest process for each fingerprint pass. Profiling never changes result keys (see README, Profiling).
- Added `--mode fresh` to `scripts/benchmark.ts` to measure fully reused runs in new CLI processes.
- Improved fully reused runs: installed-package tree records are read from one per-project pack instead of one file per package, and each process keeps them, their native check inputs, `package.json` declarations and the parsed Yarn state and lockfile across phases. Every phase still checks every installed member's metadata under the same two-second rule, and result keys are unchanged.
- Improved fully reused runs: the host graph is reused across passes and processes when every probe, resolved path, `node_modules` search path and read file it recorded still holds, and otherwise walked again. Result keys are unchanged.
- Vite import specifiers are now packed per transform environment and read once per run, instead of one file per module.
- Fixed a missed input: a reused Vite specifier record held Vite's already-resolved imports, so a new file that would take over an import (for example `./dep.js` beside `./dep.ts`) was not seen by later processes. Records now hold the module's own source specifiers, which are resolved again, and are kept only when they reach exactly the transformed module's imports.
- Fixed a possible wrong reuse: the post-setup pass reused the pre-setup pass's resolved Vite imports, so a file created by global setup that takes over an import was not in the post-setup key, which could then hit a record made without it. Passes now re-resolve every import after global setup (whenever any project configures one) and after tests run.
- Fixed a missed input: a file a test module loaded through `createRequire(import.meta.url)('…')` was not an input, because Vite's SSR transform rewrites the call to `(0, __vite_ssr_import_N__.createRequire)(…)`, which the graph walk did not recognise. The required file is now an input, and a required native addon (`.node`) is digested as a file. Keys change once for files that load a file this way, directly or through an import.
- Improved run time and resource use: fingerprinting now runs in the Vitest process instead of two worker threads. Measured on three suites in this repository, fully reused runs took 43–135 ms less wall time and 86–285 ms less CPU, and used 30–53 MB less memory. Runs that hash everything from scratch were within about 6% either way. Result keys are unchanged.
- Improved session start: one `git rev-parse` call finds both the worktree root and the shared Git directory, and passing records for a pass are read eight at a time.
- Documented `UV_THREADPOOL_SIZE` for network filesystems (see README, Network filesystems).

## 1.0.5

- Added repository metadata required for npm provenance verification.

## 1.0.4

- Fixed installed-package validation in CI by allowing the fixture to generate its initial lockfile before checking immutable installation.

## 1.0.3

- Fixed release linting by building the linked jsdoczoom workspace before validation.

## 1.0.2

- Fixed immutable dependency installation by synchronizing the CLI path in the Yarn lockfile.
- Fixed package validation to allow the changelog included in release tarballs.

## 1.0.1

- Added content-based caching of passing Vitest results, with output checks and automatic invalidation when test inputs change.
- Improved fingerprint performance with parallel workers, asynchronous filesystem checks, bounded streaming reads, and persistent digest inventories.
- Fixed cache reuse across Git worktrees sharing an installed runtime while preserving invalidation when provider files change.
- Fixed installed-package hashing to include root permissions and distinguish file-content boundaries.
- Added a public package with plain Node imports, TypeScript declarations, a Vitest executable, and a native metadata checker compiled during installation.

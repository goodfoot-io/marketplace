# @goodfoot/vitest-cache npm package changelog

## 1.1.0

- Added `GOODFOOT_VITEST_CACHE_DIR` to move the result and digest cache from its default under `$TMPDIR/goodfoot-vitest-cache/`, for example to persistent storage.
- Removed the per-package `flock` execution lock, and with it the `flock` requirement. Concurrent runs of a package are no longer serialized; interference between them is an accepted risk (see README, Concurrent runs).
- Result keys now record the cache location, `GOODFOOT_VITEST_CACHE_DIR` or else `TMPDIR`, so existing records miss once after upgrading.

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

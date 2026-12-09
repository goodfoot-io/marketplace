---
title: TypeScript Hooks Package
summary: Shared pre-edit suppression detection and post-edit TypeScript and ESLint validation for Claude Code and Codex.
---

# typescript-hooks

TypeScript hooks for Claude Code and Codex built with the `@goodfoot/agent-hooks` SDK. Both plugins share bypass detection and TypeScript/ESLint validation checks. Claude Code checks Write/Edit/MultiEdit operations; Codex checks `apply_patch` operations; shell and other tools are outside that scope. Review the generated hook commands when granting hook trust. See the [Codex plugin](../../plugins-codex/typescript-hooks/README.md) for installation and supported patch formats.

## Hooks

### 1. Bypass Prevention (PreToolUse)

Prevents the following patterns from being added to JS/TS files:
- ESLint and Oxlint disable comments (`eslint-disable` and `oxlint-disable`, including line and next-line variants)
- Biome suppressions (`biome-ignore`, `biome-ignore-all`, `biome-ignore-start`, `biome-ignore-end`)
- Deno lint suppressions (`deno-lint-ignore`, `deno-lint-ignore-file`)
- Oxfmt ignore comments (`oxfmt-ignore` and its `prettier-ignore` alias)
- TypeScript suppression comments (`@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`)
- TypeScript `as any` type casting

**When it runs:** Before Claude Code Write/Edit/MultiEdit operations or Codex `apply_patch` operations on JavaScript/TypeScript files

**Behavior:**
- On edits, blocks new suppression matches while allowing retained or removed matches
- Denies the operation if bypass patterns are detected
- Provides detailed guidance on fixing the underlying issue
- Inspects text only. It does not run Vite+, Biome, Oxlint, Oxfmt, or Deno lint, and it does not check formatting.

### 2. TypeScript/ESLint Validation (PostToolUse)

Validates TypeScript type checking and ESLint rules after file changes.

**When it runs:** After Claude Code Write/Edit/MultiEdit operations or Codex `apply_patch` operations on TypeScript files

**Features:**
- Runs project-wide type checking using the edited project's local `tsc --noEmit`
- Runs ESLint validation using `yarn eslint:files`
- Checks up to 5 dependent files, filtering their diagnostics to missing exports/properties, argument and assignment mismatches, missing arguments, and missing required properties
- Provides detailed error output in YAML format including:
  - Error location (file, line, column)
  - Error message and code
  - Code context around the error

## TypeScript Tooling

The edited project must provide its own `tsconfig.json`, local `tsc`, and `yarn eslint:files` script. Missing tools and unparsed command failures do not currently produce validation diagnostics.

This workspace pins the native compiler to `typescript@7.1.1-rc` for its own typecheck and compiled-hook tests. Installed hooks still use the compiler supplied by the edited project.

The swallowed-error scan parses files through the TypeScript 7.1 API and the matching `@typescript/typescript-wasip1-wasm@7.1.1-rc` reactor. Each plugin build ships the compressed reactor and its third-party notices alongside the compiled hook. Parsing does not depend on the edited project's compiler version.

Yarn's built-in `compat/typescript` patch targets PnP and does not apply to the native compiler's package layout. The repo uses `nodeLinker: node-modules` and disables the patch with `.yarn/plugins/@yarnpkg/plugin-disable-typescript-compat.cjs`. See [yarnpkg/berry#7191](https://github.com/yarnpkg/berry/issues/7191).

TypeScript 6+ no longer auto-includes every installed `@types/*` package; `tsconfig.json` explicitly lists `"types": ["node"]` to keep Node globals (`process`, `Buffer`, `node:fs`, etc.) available.

## Development

### Install Dependencies

```bash
yarn install
```

### Build Hooks

```bash
yarn build
```

This runs `build:claude` and `build:codex`, generating manifests at `../../plugins-claude/typescript-hooks/hooks/hooks.json` and `../../plugins-codex/typescript-hooks/hooks/hooks.json`. Claude bundles go in `hooks/bin/`; Codex bundles go directly in `hooks/`. Run either target separately with `yarn build:claude` or `yarn build:codex`.

### Run Tests

```bash
yarn test
```

### Type Check

```bash
yarn typecheck
```

## Project Structure

```
packages/typescript-hooks/
├── src/
│   ├── eslint-typescript-bypass.ts   # PreToolUse hook
│   ├── typescript-check.ts           # Claude PostToolUse hook
│   ├── codex/                        # Codex apply_patch adapters
│   └── shared/                       # Checks shared by both agents
├── test/
│   ├── eslint-typescript-bypass.test.ts
│   └── typescript-check.test.ts
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

## Plugin Integration

Claude Code loads `plugins-claude/typescript-hooks/hooks/hooks.json`, which uses bundles in `hooks/bin/`. Codex loads `plugins-codex/typescript-hooks/hooks/hooks.json`, which uses bundles directly in `hooks/`. See the [Claude plugin](../../plugins-claude/typescript-hooks/README.md) and [Codex plugin](../../plugins-codex/typescript-hooks/README.md) for installation.

## Configuration

### Timeouts

- PreToolUse (bypass prevention): 10 seconds
- PostToolUse (TypeScript/ESLint): 60 seconds

These can be adjusted in the hook source files.

### Hook Logs

Set `AGENT_HOOKS_LOG_FILE` to write hook execution logs:

```bash
AGENT_HOOKS_LOG_FILE=/tmp/typescript-hooks.log claude
```

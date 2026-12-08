---
title: TypeScript Hooks for Claude Code
summary: Install and use the Claude Code plugin for JS and TypeScript suppression detection and post-edit validation.
---

# TypeScript Hooks Plugin

A Claude Code plugin that enforces TypeScript and ESLint quality standards through automated hooks.

## Overview

This plugin provides two hooks that run automatically during Write/Edit/MultiEdit operations:

1. **Bypass Prevention** (PreToolUse)
2. **TypeScript/ESLint Validation** (PostToolUse)

## Features

### 1. Bypass Prevention

Blocks newly added suppressions for ESLint, Biome, Oxlint, Oxfmt, Deno lint, and TypeScript, as well as `as any` casts. See the [shared bypass rules](../../packages/typescript-hooks/README.md#1-bypass-prevention-pretooluse) for the supported directives. This hook does not run a linter or formatter.

**Why?** Forces proper type-safe code and encourages fixing underlying issues rather than bypassing rules.

**When it runs:** Before Write/Edit/MultiEdit operations on JavaScript/TypeScript files

**Behavior:**
- On edits, blocks new suppression matches while allowing retained or removed matches
- Denies the operation if bypass patterns are detected
- Provides detailed guidance on fixing the underlying issue

### 2. TypeScript/ESLint Validation

**Validates:**
- TypeScript type checking using `tsc --noEmit`
- ESLint rules using `yarn eslint:files`
- Type errors in dependent files that import the edited file

**Features:**
- Runs project-wide TypeScript type checking
- Checks up to 5 dependent files for type errors
- Provides detailed error output in YAML format including:
  - Error location (file, line, column)
  - Error message and code
  - Code context around the error

**When it runs:** After Write/Edit/MultiEdit operations on TypeScript files

## Installation

### From Local Plugin Directory

1. Add the plugin to your `.claude/settings.json`:

```json
{
  "plugins": [
    {
      "source": "file:///workspace/plugins-claude/typescript-hooks",
      "enabled": true
    }
  ]
}
```

2. Reload Claude Code or restart the session

## Configuration

### Hook Timeouts

- PreToolUse (bypass prevention): 10 seconds
- PostToolUse (TypeScript/ESLint): 60 seconds

### Hook Logs

Set `AGENT_HOOKS_LOG_FILE` to write hook execution logs:

```bash
AGENT_HOOKS_LOG_FILE=/tmp/typescript-hooks.log claude
```

## Development

### Project Structure

The hooks are implemented in TypeScript using the `@goodfoot/agent-hooks` SDK. Shared checks also power the [Codex plugin](../../plugins-codex/typescript-hooks/README.md):

```
packages/typescript-hooks/           # Source package
├── src/
│   ├── eslint-typescript-bypass.ts  # PreToolUse hook
│   ├── typescript-check.ts          # PostToolUse hook
│   ├── codex/                       # Codex adapters
│   └── shared/                      # Checks shared by both agents
├── test/
│   └── *.test.ts                    # Unit tests
└── package.json

plugins-claude/typescript-hooks/     # Plugin directory
├── .claude-plugin/
│   └── plugin.json                  # Plugin manifest
├── hooks/
│   ├── hooks.json                   # Generated hook configuration
│   └── bin/                         # Compiled hooks (.mjs files)
└── README.md
```

### Building Hooks

From the workspace root:

```bash
cd packages/typescript-hooks
yarn install
yarn build
```

This builds both Claude Code and Codex plugins, generating `plugins-claude/typescript-hooks/hooks/hooks.json` and `plugins-codex/typescript-hooks/hooks/hooks.json`. Claude bundles go in `hooks/bin/`; Codex bundles go directly in `hooks/`. Use `yarn build:claude` or `yarn build:codex` to build one plugin.

### Running Tests

```bash
cd packages/typescript-hooks
yarn test
```

### Modifying Hooks

1. Edit the TypeScript source files in `packages/typescript-hooks/src/`
2. Run `yarn build` to recompile
3. The updated hooks are automatically output to the plugin directory

## File Pattern Support

- **Bypass Prevention**: `*.js`, `*.jsx`, `*.ts`, `*.tsx`, `*.mjs`, `*.cjs`, `*.mts`, `*.cts`
- **TypeScript Validation**: `*.ts`, `*.tsx`, `*.mts`, `*.cts`

## Dependencies

The hooks require:
- Node.js >= 20.11.0
- `npx` - Node package execution
- `yarn` - Package manager (for ESLint)
- `rg` (ripgrep) - Fast file searching

## Troubleshooting

### Hooks Not Running

1. Verify plugin is enabled in `.claude/settings.json`
2. Ensure hooks are built: `cd packages/typescript-hooks && yarn build`
3. Set `AGENT_HOOKS_LOG_FILE` to capture execution logs

### False Positives

If a hook incorrectly blocks valid code:

1. Review the pattern matching in the hook source
2. Run tests to verify behavior: `yarn test`
3. File an issue with the code sample

## License

MIT

## Resources

- [Claude Code Hooks Documentation](https://code.claude.com/docs/en/hooks)
- [Agent Hooks SDK](../../packages/agent-hooks/README.md)

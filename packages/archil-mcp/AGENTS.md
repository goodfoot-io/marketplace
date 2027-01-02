# archil-mcp

This package is a stdio MCP server for one existing Archil disk. It is a software project and a member of the Yarn 4 workspace at `/workspace`. Its thirteen tools are backed by Archil serverless executions and the disk's object (S3) API. The user-facing overview is [README.md](README.md). This file covers how to work on the package.

## Sources of truth

`src/` is the authority for behavior. The docs describe current usage only; there are no design documents to keep in step.

- **Generated from source:** the README's **Tools** section (from `src/contracts.ts` and `src/server.ts`), the option list and the `shell`, `cp`, `config` and `init` help in [docs/configuration.md](docs/configuration.md) (from `USAGE`, `SHELL_USAGE`, `COPY_USAGE`, `CONFIG_USAGE` and `INIT_USAGE` in `src/config.ts`), the config key table and env variable list there and all of [archil-mcp.schema.json](archil-mcp.schema.json) (from `CONFIG_FILE_KEYS` in `src/config-file.ts`), the error table in [docs/results.md](docs/results.md) (from `DEFAULT_RECOVERY` in `src/errors.ts`), and all of [docs/tools.json](docs/tools.json). Each generated block sits between `<!-- BEGIN GENERATED: … -->` and `<!-- END GENERATED: … -->`; never edit inside one. Run `yarn workspace @goodfoot/archil-mcp run docs` after changing the source; `tests/docs.test.ts` fails when a generated part is stale.
- **Hand-written:** the prose around those blocks, plus the per-tool explanations and per-error meanings in `scripts/docs/guide.ts`. Both records are keyed by the source unions, so a new tool or error code fails typecheck until it is explained. When behavior changes, update the matching prose in the same change.

## Source map

| Path | Owns |
|---|---|
| `src/main.ts` | CLI exit codes: help and version exit 0, a usage error exits 2, a local startup failure (log, state directory, spool) or unconfirmed cleanup exits 1. Imports each command's module only when it runs and enables Node's compile cache. Also wires SIGINT and SIGTERM. |
| `src/config.ts` | Option, environment and config-file precedence, region endpoints, `DEFAULT_BASE_IMAGE`, `DEFAULT_LIMITS`, the usage texts and `explainConfig` |
| `src/config-file.ts` | `archil-mcp.json`: `CONFIG_FILE_KEYS` (the single key table for parsing, the `config` command, docs and schema), discovery, merging and the secret and endpoint refusals |
| `src/env-file.ts` | `.env.archil` and `.env`: discovery beside the project or the `--config` file, the strict and shared parsers, the endpoint, `ARCHIL_MCP_CONFIG` and permission refusals, and the readable-file warning |
| `src/config-error.ts`, `src/config-cli.ts` | `ConfigError`, `HelpRequested`, `VersionRequested` (kept apart to avoid an import cycle); the `archil-mcp config` command |
| `src/startup.ts` | `openRuntime`, shared by the server and the shell: the local steps (logger, state directory, spool) up front, then the preparation gate. `prepare()` starts it in the background: it loads the `disk` SDK and execution manager, runs the control and object checks together, and reconciles the ledger, including checkout delegation cleanup, which only new executions and shutdown wait for. `backend()` awaits the gate. It keeps a definitive failure (`PROVIDER_REJECTED`) and retries a transient one (`RESOURCE_UNAVAILABLE`). `close` releases everything. `openObjectAccess` runs only the two checks and returns the `ObjectClient`, for `cp`. |
| `src/serve.ts`, `src/version.ts` | `startServer`: loads the bundled skill, then serves both protocol eras through `serveMcp` (the SDK's `serveStdio` with a per-era `createServer` factory over `ObservedStdioTransport`, whose close shuts the server down), calls `prepare()`, and handles shutdown. A factory failure logs `server.factory_failed` and exits 1; transport errors log `server.protocol_error`. `SERVER_VERSION` lives apart, so the CLI commands can print it without loading the MCP SDK. |
| `src/shell.ts`, `src/shell-cli.ts` | `archil-mcp shell`: line parsing, built-in commands, output streaming and status mapping (`shell.ts`); modes, prompt, Ctrl-C and process wiring (`shell-cli.ts`). It runs every line through `ExecutionManager`, so a behavior change there affects the shell and the MCP tools alike. |
| `src/copy.ts`, `src/copy-cli.ts` | `archil-mcp cp`: operand parsing, planning, uploads (single PUT or multipart), resumable downloads, retries and interrupt cleanup (`copy.ts`); reporting, progress line and exit status (`copy-cli.ts`). Its arguments are parsed by `parseCopyConfig` in `config.ts`, whose `COPY_USAGE` feeds the generated `copy-help` block. Streaming, conditional and multipart requests live in `ObjectClient`. |
| `src/init.ts`, `src/prompt.ts` | `archil-mcp init`: the setup wizard (key check, disk choice or creation, in-place updates of `./archil-mcp.json` and `./.env.archil`, `.gitignore` offer, post-write check) with injectable account and check dependencies (`init.ts`); the terminal prompter with hidden input, menus, confirmations and Ctrl-C handling (`prompt.ts`). Its `INIT_USAGE` lives in `config.ts` and feeds the generated `init-help` block. |
| `src/instructions.ts` | The built-in server instructions (ending in the contract version), the configured `instructions` appended after them, and the startup notice when both pass Claude Code's 4,096 characters |
| `src/contract-version.ts` | The contract version: an 8-hex-digit hash over the tool names, descriptions and input schemas, shown in the instructions, `list_processes includeServerInfo` and `server.ready` |
| `src/skills.ts`, `skills/` | The bundled skill (`skills/archil-mcp/SKILL.md`, served as `skill://archil-mcp/SKILL.md`) and its strict loader, which rejects any catalog but exactly that one skill. The loader reads the whole bundle into memory at startup, so a running server keeps serving what it started with. Only `serve.ts` imports it; `startServer` loads it once, and the `serveStdio` factory passes it in `extensions` of every server instance. A content change needs no source change, but update the body and file-manifest assertions in `tests/skills.test.ts`, and its README-clause test while the placeholder sentence remains |
| `src/server.ts` | `createServer(deps, era)`: the extensions per era (Skills on both, Tasks only on 2026-07-28), tool registration, annotations (short titles shown by Claude Code), the `exec_command` task decision for requests that declare tasks, and progress notifications for slow calls |
| `src/tool-result.ts` | Rendering a tool's structured result or error to the plain-text `CallToolResult`, with the result byte budget and the 16 MiB outgoing bound; shared by the tool wrapper and the task store. `toErrorResult` takes the called tool's argument guide; the task store's internal re-parse passes none |
| `src/invalid-arguments.ts` | The teaching `INVALID_ARGUMENT` text for a schema failure: `nearestKey`, the accepted keys derived from the published JSON Schema (nested objects too), the example call from `TOOL_EXAMPLES` in `src/contracts.ts`, and the byte layout that keeps both inside the 900-byte detail cap |
| `src/task-store.ts` | `ExecutionTaskStore`, the Tasks extension's store: a stateless view of `ExecutionManager` task bindings. The task ID is the execution ID, and a completed result is the `read_process {until:"exit"}` page |
| `src/response-text.ts` | Codex-style plain-text rendering of every tool result and error |
| `src/result-budget.ts` | UTF-8 byte accounting for rendered plain-text results |
| `src/contracts.ts` | Tool names, descriptions, input and output schemas, and the example call per tool (`TOOL_EXAMPLES`) |
| `src/errors.ts` | `ErrorCode`, `DomainError`, credential redaction (`sanitize`) |
| `src/checkout.ts` | `checkoutPaths` normalization, validation and provider delegation path mapping |
| `src/delegation-cleanup.ts` | Conservative selection and verified revocation of orphaned checkout delegations |
| `src/execution-manager.ts` (large; read by section) | Admission, records, checkout ownership, deadlines, input, cursors, termination, delegation cleanup, durability, retention, and task bindings (the task decision, frozen verdicts, cancel through the terminate stop gate, and pins that keep each sent `ttlMs` honest) |
| `src/execution-handles.ts` | `resolveHandleReference`: the pure rules that turn an exact ID, label or ID suffix (`MIN_SUFFIX_LENGTH`) into one execution or `EXECUTION_AMBIGUOUS` / `EXECUTION_NOT_FOUND` with candidates, and `editDistance` for near misses. Tasks never use it |
| `src/exit-status.ts` | Exit-status files: `exitStatusPath`, `parseExitStatus` and `ObjectExitStatusStore`, which reads, removes and sweeps them over the object API to settle `unknown` executions |
| `src/execution-registry.ts` | `ExecutionRegistry`: the per-instance `executions/<pid>-<instance>.json` file in the state directory (an allow-listed `PersistedExecution`, coalesced atomic writes, adopt-by-rename of exited instances at open and on every peer read, liveness by PID plus `/proc` start time, read-only peers) |
| `src/runtime.ts` | The guest bootstrap script: the `/bin/sh` launcher, the Bash body, tool-prefix environment, the optional switch to the file owner's account and the post-command exit-status file write |
| `src/adapters/types.ts`, `src/adapters/archil.ts` | Provider-neutral interfaces and the `disk` SDK implementation, including `ProviderError` classification and host delegation listing/revocation for cleanup fallback |
| `src/object-client.ts` | Bounded fetch client for the object API, its status-to-error mapping, read retries and verified write settlement |
| `src/files.ts`, `src/edit.ts`, `src/delete.ts`, `src/line-pages.ts`, `src/tail-pages.ts`, `src/grep.ts`, `src/paths.ts`, `src/glob.ts`, `src/tree-scan.ts` | The eight file tools, edit application, the batched delete loop and its verification listing, forward and tail (`from: "end"`) text line paging, the grep search loop and its regex worker, the `/mnt/archil` path policy, the glob compiler and recursive tree scanning |
| `src/tokens.ts` | HMAC token codec and the bounded continuation store |
| `src/output/transcript.ts`, `src/output/terminal.ts` | Per-execution transcript spool with loss accounting; terminal escape and redraw cleaning |
| `src/ownership-store.ts` | Shared state directory, its cleanup target, and the atomic orphan ledger for checkout delegations |
| `src/logging.ts` | Optional private JSONL diagnostics |
| `tests/*.test.ts` | Unit tests. They use fakes and need no network. `tests/tasks.test.ts` covers both protocol eras and `exec_command` tasks end to end. |
| `tests/support/mcp.ts`, `tests/support/normalize.ts` | `connectServer`, which connects an in-memory client of either era (optionally declaring tasks) to the server composed as `startServer` composes it; `startStdioServer`, which runs the real `startServer` on stdio-shaped streams; and `normalizeNoise`, which masks execution IDs, elapsed seconds and cursors so two rendered results compare as text |
| `tests/live/` | Live suites that create and delete real Archil resources (`checkout.test.ts` covers checkout paths, `shell.test.ts` the shell, `copy.test.ts` the copy command). Run them only through `test:live`. |
| `scripts/docs/` | The documentation generator (`render.ts`, `generate.ts`) and its hand-written prose (`guide.ts`) |
| `scripts/smoke-pack.ts` | The `smoke:pack` check: packs the package and runs the tarball through `npx` in an isolated environment |
| `scripts/live-task-gate.ts` | The MCP server with a 30-second task pin window, for the interactive Claude Code task gate; run it with `tsx` from a checkout. It is the only caller of `RuntimeTuning`, which is never a user setting (asserted in `tests/config.test.ts`) |
| `docs/` | Usage documentation: configuration, results and errors, and the generated `tools.json` |

## Validate

Run commands scoped to this package; never run them repo-wide.

```bash
yarn workspace @goodfoot/archil-mcp run typecheck
yarn workspace @goodfoot/archil-mcp run lint
yarn workspace @goodfoot/archil-mcp run test
yarn workspace @goodfoot/archil-mcp run build
yarn workspace @goodfoot/archil-mcp run docs
```

`test:live` creates paid Archil resources. It needs `ARCHIL_API_KEY` and `ARCHIL_REGION`; the suite loads `packages/archil-mcp/.env`. Never print or read that file's contents directly. Load it with `set -a; . ./.env; set +a`. Run the live suite when you change adapters, the bootstrap, the object client, checkout release or durability.

`smoke:pack` packs the package as a release would and runs the tarball through `npx -y` with its own empty npm cache, home and working directory. It checks the packed file list (the entry point and its shebang, schema, docs, changelog and bundled skill; no sources, tests, scripts or env files), the packed manifest, that `--version` and each command's `--help` exit 0 with the text from the source, and that the packed server serves the bundled skill through `skills/list` with unreachable Archil endpoints. The first `npx` run installs dependencies from the registry, so it needs network access; it publishes nothing. Run it before every release, and whenever you change `package.json` (`bin`, `files`, `dependencies`, `engines`), the entry point, the build or the `skills/` folder. Add `--keep` to keep its temporary directory.

```bash
yarn workspace @goodfoot/archil-mcp run smoke:pack
```

## Load-bearing conventions

- **Archil runs commands with `/bin/sh` (dash).** Any change to the launcher in `src/runtime.ts` must stay POSIX `sh` until the `exec bash` line. The `__ARCHIL_MCP_BOOTSTRAP_<nonce>__` sentinel and the exit codes 125 and 127 are matched in `src/execution-manager.ts`.
- **Never manufacture outcomes.** Do not invent exit codes, `signal` values or confirmed durability or cleanup. Only provider evidence moves `cleanup` or `durability` to `confirmed`. For a serverless command that evidence is Archil's completed exit together with its documented commit-before-return guarantee, read with the commit-failure notice at the end of stderr (`COMMIT_FAILURE_NOTICE`); the detail says so, and the server makes no request of its own after the command.
- **Writes are verified before any resend.** `ObjectClient.put` (used by `write_file` and `edit_file`) reads the object back after every ambiguous byte PUT and resends the same bytes, up to `WRITE_MAX_ATTEMPTS` sends in all, only while that read proves the previous attempt did not apply: the object still holds the `prior` content read under the guard or by an edit, or is absent when there was no prior. It never resends on an `unknown` read-back and never claims landed or not applied without one. Streaming PUTs, budgetless PUTs, multipart completion and command submission are not replayed; an ambiguous result that cannot be settled is `OUTCOME_UNKNOWN` (with `sentMd5`, `beforeMd5` and the observed state) or a `failedToStart`/`unknown` record.
- **A delete is proven by a listing, never by Archil's answer.** DeleteObjects answers `Deleted` for a directory that still has contents and for a path through a symbolic link. `src/delete.ts` counts a key as gone only when a later listing no longer shows it, and a directory that holds a file no listing shows (a name that is not UTF-8) stays listed. Never report a deletion as complete without that listing.
- **The write guard compares content, never the ETag.** `expectedEtag` on `write_file` and `edit_file` is checked against the MD5 of the bytes read just before the write, because Archil leaves ETags stale after mount writes and non-MD5 for mount-created files. No recovery text may tell a caller to drop the guard. `STAT_ETAG_EQUALS_PUT_MD5` stays false until the live check in `tests/live/files.test.ts` has passed; only then may an `OUTCOME_UNKNOWN` recovery offer `stat_file`'s ETag.
- **Never start a dedicated sandbox.** Every command is a serverless execution. The server sets no maximum on `timeoutSeconds`: a budget Archil refuses is reported as Archil's error, never moved to other compute.
- **Delegation cleanup is fallback only.** Normal serverless teardown releases checkout delegations. Host cleanup uses only `listDelegations`/`revokeDelegation`, only revokes orphaned entries after the client is confirmed gone, matches paths conservatively, and never calls `revokeAllDelegations` or force-checkout.
- **Root bootstrap utilities come from the image PATH.** The bootstrap runs as root before the `commandUser` privilege drop, while the shared tool directories are writable by the command user. Resolve every utility it calls from the pre-export image PATH or trusted system paths, never from the tool-prefixed PATH.
- **Keep credentials out of output.** The API key never reaches the guest, responses, transcripts, logs or the ledger. Pass any new error text through `sanitize`.
- **Keep CLI tests away from the package's `.env`.** The package directory holds the live `.env`, and the CLI loads `.env` and `.env.archil` from its working directory. Unit tests that run the CLI or parse config use a scratch working directory (as `tests/cli.test.ts` and `tests/config.test.ts` do) or `--no-env-file`, so they never pick up the real key.
- **The server validates tool arguments itself.** `src/server.ts` publishes the zod schemas in `tools/list` but parses arguments in each handler, so invalid input returns the documented `INVALID_ARGUMENT` result. Do not switch to the MCP SDK's built-in input validation: it answers with plain-text errors outside the error contract.
- **Tool descriptions and parameter descriptions are what the model reads.** Edit them in `src/contracts.ts`, then regenerate the docs.
- **Each kind of guidance has one home.** Write as few tokens as keep the meaning, and put each fact in one place:

  | Home | Holds |
  |---|---|
  | Built-in instructions (`src/instructions.ts`) | One line per rule agents get wrong, the skill pointer and the contract version; at most 2,048 characters, so the configured `instructions` keep the other half of Claude Code's 4,096 |
  | Tool descriptions (`src/contracts.ts`) | Shape, the defaults and caps that change behaviour, which tool to prefer, and the next call for a partial or uncertain result |
  | Bundled skill (`skills/`) | The manual |
  | Result and error text (`src/response-text.ts`, `src/errors.ts`) | The next call at the point of need |

  `tests/operating-rules.test.ts` pins the required rules by their key tokens and checks that every parameter the instructions name exists. A rewrite may reword a rule but must keep its tokens.
- **The contract version is derived, never bumped.** It changes by itself when a tool name, parameter or description changes. A released contract change still needs a CHANGELOG line.
- Package rules from `packages/CLAUDE.md` apply: no `any`, no disabled TypeScript, ESLint or Biome rules, and no simulated functionality.

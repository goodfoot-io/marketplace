/**
 * Pins what each parameter description must tell a caller who sees only the
 * schema: its default, its cap and the consequence it would otherwise learn
 * by failing. Each rule is checked by the tokens that carry its meaning, not
 * by its sentence, so rewording passes and dropping a rule fails. Defaults
 * that follow startup options are checked with non-CLI values, so a
 * hard-coded number fails.
 *
 * @summary Pinned-token and length tests for the published parameter descriptions
 */

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_LIMITS } from "../src/config.js";
import {
  buildInputSchemas,
  MAX_WAIT_SECONDS,
  type StartupDefaults,
  TOOL_NAMES,
  type ToolName,
} from "../src/contracts.js";
import { MIN_SUFFIX_LENGTH } from "../src/execution-handles.js";

const DEFAULTS: StartupDefaults = { vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 300 };
const CLI_DEFAULTS: StartupDefaults = { vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 120 };
const CAP = String(MAX_WAIT_SECONDS);
const DEDICATED = String(DEFAULT_LIMITS.serverlessMaxSeconds);
const SUFFIX = `at least ${MIN_SUFFIX_LENGTH} characters`;

interface JsonProperty {
  description?: string;
  items?: { properties?: Record<string, JsonProperty> };
}

/**
 * The published description of one parameter.
 *
 * @param tool - Tool publishing the parameter
 * @param parameter - Parameter name, or `edits.<name>` for an edit item's key
 * @param defaults - Startup defaults the schema is built with
 * @returns The description text, empty when it has none
 */
function description(tool: ToolName, parameter: string, defaults: StartupDefaults = DEFAULTS): string {
  const schema = z.toJSONSchema(buildInputSchemas(defaults)[tool], { io: "input" }) as {
    properties: Record<string, JsonProperty>;
  };
  const [outer, inner] = parameter.split(".");
  const property = schema.properties[outer ?? ""];
  if (inner === undefined) return property?.description ?? "";
  return property?.items?.properties?.[inner]?.description ?? "";
}

const RULES: [tool: ToolName, parameter: string, tokens: string[]][] = [
  ["read_process", "cursor", ["Without cursor or from", "current end", "arrives during the call", 'until: "exit"']],
  ["read_process", "from", ['"start"', "earliest retained output", '"end"']],
  ["terminate_process", "from", ['"start"', '"end"', 'defaults to "end"']],
  ["read_process", "until", ["exit", "end of the output", "burst", "state change"]],
  ["read_process", "waitSeconds", ["defaults to 10", CAP, "--max-wait-seconds", "does not extend"]],
  ["write_stdin", "waitSeconds", ["defaults to 1", CAP, "--max-wait-seconds", "does not extend"]],
  ["terminate_process", "waitSeconds", ["defaults to 10", CAP, "--max-wait-seconds"]],
  ["exec_command", "waitSeconds", ["defaults to 10", CAP, "--max-wait-seconds", "does not extend", "stdin"]],
  ["exec_command", "timeoutSeconds", ["defaults to 300", "dedicated", DEDICATED, "fsync", "output so far is kept"]],
  ["exec_command", "vcpuCount", ["defaults to 2", "independent", "memSizeMib"]],
  ["exec_command", "memSizeMib", ["defaults to 4096", "independent", "vcpuCount"]],
  [
    "exec_command",
    "checkoutPaths",
    [
      "already exist",
      "read-only",
      "edit_file",
      "write_file",
      ".git/worktrees",
      "ends on its own",
      "committed",
      "unless its durability",
      "unflushed",
    ],
  ],
  ["exec_command", "checkoutWaitSeconds", ["DELEGATION_CONFLICT", "timeoutSeconds", "300"]],
  ["exec_command", "operationId", ["list_processes", "changes state", "OPERATION_CONFLICT"]],
  [
    "exec_command",
    "label",
    ["list_processes", "verbose", "first line of compact results", "handle", "state directory", "secret"],
  ],
  ["read_process", "executionId", ["full ID", "exact label", "suffix", SUFFIX, "EXECUTION_AMBIGUOUS", "candidates"]],
  [
    "write_stdin",
    "executionId",
    ["full ID", "exact label", "suffix", SUFFIX, "EXECUTION_AMBIGUOUS", "nothing is sent"],
  ],
  [
    "terminate_process",
    "executionId",
    ["full ID", "exact label", "suffix", SUFFIX, "EXECUTION_AMBIGUOUS", "nothing is stopped", "no-op"],
  ],
  ["list_processes", "label", ["exactly", "includeCompleted", "not with operationId"]],
  ["exec_command", "env", ["PATH", "refused", "export PATH", "path setting"]],
  ["read_file", "lineCharOffset", ["line", "from 0", "not a file offset"]],
];

describe("pinned parameter descriptions", () => {
  it.each(RULES)("%s %s", (tool, parameter, tokens) => {
    const text = description(tool, parameter);
    for (const token of tokens) expect(text, token).toContain(token);
  });

  it("interpolate the startup timeout default rather than hard-coding it", () => {
    expect(description("exec_command", "timeoutSeconds", CLI_DEFAULTS)).toContain("defaults to 120");
    expect(description("exec_command", "checkoutWaitSeconds", CLI_DEFAULTS)).toContain("120");
    expect(description("exec_command", "timeoutSeconds")).not.toContain("120");
  });
});

/** The guard both write tools share, pinned once the descriptions name the Content MD5. */
const GUARD_TOKENS = [
  "Content MD5",
  "read_file",
  "FILE_CHANGED",
  "nothing is written",
  "WRITE_NOT_APPLIED",
  "conditional",
  "lands late",
  "overwritten",
];

describe("pinned guard descriptions", () => {
  it.each([["write_file"], ["edit_file"]] as const)("%s expectedEtag names the content MD5 and its limits", (tool) => {
    const text = description(tool, "expectedEtag");
    for (const token of GUARD_TOKENS) expect(text, token).toContain(token);
    expect(text).not.toContain("without expectedEtag");
    expect(text).not.toMatch(/omit it/u);
  });
});

describe("pinned checkout descriptions", () => {
  it.each([
    [
      "write_file",
      ["DELEGATION_CONFLICT", "defaults to 0", "fails at once", CAP, "reads the file again", "overwrites"],
    ],
    ["edit_file", ["DELEGATION_CONFLICT", "defaults to 0", "fails at once", CAP, "reads the file again", "edits"]],
  ] as const)("%s checkoutWaitSeconds states the default, cap and re-check after the wait", (tool, tokens) => {
    const text = description(tool, "checkoutWaitSeconds");
    for (const token of [...tokens, "expectedEtag"]) expect(text, token).toContain(token);
  });

  it("list_processes includeCheckouts names the states, the holder and an unavailable listing", () => {
    const text = description("list_processes", "includeCheckouts");
    for (const token of ["active", "pending", "orphaned", "another client", "unavailable", "never as no holds"])
      expect(text, token).toContain(token);
  });
});

describe("description length", () => {
  it.each(TOOL_NAMES.map((tool) => [tool]))("keeps every %s parameter description within 600 characters", (tool) => {
    const schema = z.toJSONSchema(buildInputSchemas(DEFAULTS)[tool], { io: "input" }) as {
      properties: Record<string, JsonProperty>;
    };
    for (const [name, property] of Object.entries(schema.properties)) {
      expect(property.description?.length ?? 0, name).toBeLessThanOrEqual(600);
      for (const [inner, nested] of Object.entries(property.items?.properties ?? {}))
        expect(nested.description?.length ?? 0, `${name}.${inner}`).toBeLessThanOrEqual(600);
    }
  });
});

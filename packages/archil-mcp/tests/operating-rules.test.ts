/**
 * Pins the operating rules the server publishes. Each rule is checked by the
 * tokens that carry its meaning, not by its sentence, so rewording passes and
 * dropping a rule fails. Also holds the built-in instructions to half of
 * Claude Code's 4,096-character limit, checks that every parameter they name
 * exists, and covers the derived contract version.
 *
 * @summary Pinned-rule, size and identifier tests for instructions and tool descriptions, and contract-version tests
 */

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { contractVersion, hashContract, type ToolContract } from "../src/contract-version.js";
import { buildInputSchemas, TOOL_DESCRIPTIONS, TOOL_NAMES, type ToolName } from "../src/contracts.js";
import { SERVER_INSTRUCTIONS } from "../src/instructions.js";
import { BUNDLED_SKILL_URI } from "../src/skills.js";

type Where = ToolName | "instructions";

const DEFAULTS = { vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 300 };

/** Where a rule must live, and the tokens that carry its meaning. */
const RULES: [rule: string, where: Where, tokens: string[]][] = [
  ["continuation", "exec_command", ["read_process", "cursor", 'from: "end"']],
  ["durability", "exec_command", ["unverified"]],
  ["write race", "write_file", ["open", "old file"]],
  ["etag", "edit_file", ["expectedEtag", "FILE_CHANGED"]],
  ["etag source", "stat_file", ["ETag", "expectedEtag", "Content MD5", "read_file"]],
  ...(["read_file", "stat_file", "list_files", "glob", "edit_file"] as const).map((tool): [string, Where, string[]] => [
    "symlink route",
    tool,
    ["ymlink", "exec_command"],
  ]),
  ["symlinked directory", "read_file", ["SYMLINK_NOT_FOLLOWED"]],
  ["symlinked directory", "list_files", ["SYMLINK_NOT_FOLLOWED"]],
  ["symlinked directory", "glob", ["SYMLINK_NOT_FOLLOWED"]],
  ["special entry", "stat_file", ["special"]],
  ["tail read", "read_file", ['from: "end"']],
  ["log watching", "instructions", ['read_file from: "end"', "grep", "sleep N; tail"]],
  [
    "read preference",
    "instructions",
    ["read_file", "grep", "glob", "list_files", "stat_file", "cat", "grep -r", "ls", "find"],
  ],
  ["delete preference", "instructions", ["delete_files", "rm -rf"]],
  ["delete preference", "delete_files", ["rm -rf", "checkoutPaths", "dryRun"]],
  ["delete continuation", "delete_files", ["Incomplete", "same call again"]],
  ["read preference", "list_files", ["find"]],
  ["read preference", "glob", ["find"]],
  ["operationId", "instructions", ["Set operationId", "list_processes"]],
  ["skill pointer", "instructions", [BUNDLED_SKILL_URI]],
  ["contract", "instructions", [`Contract ${contractVersion()}`]],
];

const text = (where: Where): string => (where === "instructions" ? SERVER_INSTRUCTIONS : TOOL_DESCRIPTIONS[where]);

describe("pinned rules", () => {
  it.each(RULES)("%s in %s", (_rule, where, tokens) => {
    for (const token of tokens) expect(text(where), token).toContain(token);
  });
});

describe("pinned write-guard rules", () => {
  it("write tools say what expectedEtag compares, and stat_file points to it", () => {
    for (const tool of ["write_file", "edit_file"] as const)
      for (const token of ["expectedEtag", "Content MD5", "FILE_CHANGED"])
        expect(TOOL_DESCRIPTIONS[tool], `${tool} ${token}`).toContain(token);
    expect(TOOL_DESCRIPTIONS.stat_file).toContain("Content MD5");
    expect(TOOL_DESCRIPTIONS.stat_file).not.toMatch(/ETag for expectedEtag/u);
  });
});

describe("pinned parameter rules", () => {
  it("read_process cursor says what omitting it does", () => {
    const schema = z.toJSONSchema(buildInputSchemas(DEFAULTS).read_process, { io: "input" }) as {
      properties: Record<string, { description?: string }>;
    };
    const cursor = schema.properties.cursor?.description ?? "";
    for (const token of ["Without cursor or from", "current end", 'until: "exit"'])
      expect(cursor, token).toContain(token);
  });
});

describe("built-in instructions", () => {
  it("leave at least half of Claude Code's 4,096 characters to the configured text", () => {
    expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(2048);
  });

  it("name only parameters that some tool publishes", () => {
    const schemas = buildInputSchemas(DEFAULTS);
    const parameters = new Set(
      TOOL_NAMES.flatMap((name) =>
        Object.keys((z.toJSONSchema(schemas[name], { io: "input" }) as { properties: object }).properties),
      ),
    );
    const named = SERVER_INSTRUCTIONS.match(/\b[a-z]+[A-Za-z]*(?:Id|Seconds|Paths)\b/gu) ?? [];
    expect(named.length).toBeGreaterThan(0);
    for (const name of named) expect(parameters, name).toContain(name);
  });
});

const BASE: ToolContract = {
  names: ["read_file", "glob"],
  descriptions: { read_file: "Read a file.", glob: "Find files." },
  schemas: { read_file: { type: "object", properties: { path: { type: "string" } } }, glob: { type: "object" } },
};

describe("contract version", () => {
  it("is 8 hex digits and stable across calls", () => {
    expect(contractVersion()).toMatch(/^[0-9a-f]{8}$/u);
    expect(contractVersion()).toBe(contractVersion());
    expect(hashContract(BASE)).toBe(hashContract(structuredClone(BASE)));
  });

  it("changes when a name, a description or a schema property changes", () => {
    const base = hashContract(BASE);
    expect(hashContract({ ...BASE, names: ["read_file", "find"] })).not.toBe(base);
    expect(hashContract({ ...BASE, descriptions: { ...BASE.descriptions, glob: "Find files by pattern." } })).not.toBe(
      base,
    );
    expect(
      hashContract({
        ...BASE,
        schemas: { ...BASE.schemas, read_file: { type: "object", properties: { file: { type: "string" } } } },
      }),
    ).not.toBe(base);
  });

  it("ignores object key order", () => {
    expect(hashContract({ schemas: BASE.schemas, descriptions: BASE.descriptions, names: BASE.names })).toBe(
      hashContract(BASE),
    );
  });
});

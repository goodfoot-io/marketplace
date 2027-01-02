/**
 * Checks the tool inventory, the JSON Schema published for each tool's input, and the output schemas against the contracts module.
 *
 * @summary Contract tests for tool names, descriptions and input and output schemas
 */

import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildInputSchemas,
  GREP_DEFAULT_EXCLUDE,
  OUTPUT_SCHEMAS,
  TOOL_DESCRIPTIONS,
  TOOL_NAMES,
  type ToolName,
} from "../src/contracts.js";
import { DomainError } from "../src/errors.js";
import { type ArgumentIssue, createArgumentGuide, nearestKey } from "../src/invalid-arguments.js";
import { PATH_OVERRIDE_RECOVERY } from "../src/runtime.js";

type JsonObject = Record<string, unknown>;

const DEFAULTS = { vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 300 };
const schemas = buildInputSchemas(DEFAULTS);

/**
 * The JSON Schema tools/list publishes for a tool's input.
 *
 * @param name - Tool whose input schema is converted
 * @param defaults - Default machine size and timeout baked into the schema descriptions and defaults
 * @returns The input-direction JSON Schema object
 */
function published(name: ToolName, defaults = DEFAULTS): JsonObject {
  return z.toJSONSchema(buildInputSchemas(defaults)[name], { io: "input" }) as JsonObject;
}

describe("tool inventory", () => {
  it("publishes thirteen tools, each with a description", () => {
    expect(TOOL_NAMES).toHaveLength(13);
    for (const name of TOOL_NAMES) expect(TOOL_DESCRIPTIONS[name].length).toBeGreaterThan(20);
  });
});

describe.each(TOOL_NAMES)("%s input schema", (name) => {
  it("is a closed object whose every parameter is described", () => {
    const schema = published(name);
    expect(schema.type).toBe("object");
    expect(schema.additionalProperties).toBe(false);
    for (const [parameter, property] of Object.entries(schema.properties as Record<string, JsonObject>))
      expect(String(property.description ?? ""), parameter).not.toBe("");
  });

  it("rejects unknown properties and null in place of omission", () => {
    expect(schemas[name].safeParse({ unexpected: true }).success).toBe(false);
    const properties = Object.keys(published(name).properties as JsonObject);
    const optional = properties.find(
      (property) => !((published(name).required as string[] | undefined) ?? []).includes(property),
    );
    if (optional !== undefined) expect(schemas[name].safeParse({ [optional]: null }).success).toBe(false);
  });
});

describe("native read contracts", () => {
  const message = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
    result.error?.issues.map((issue) => issue.message).join("; ") ?? "";

  it("accepts a tail read and refuses the combinations that cannot apply to it", () => {
    expect(schemas.read_file.parse({ path: "a", from: "end", limit: 5, lineNumbers: true, beforeByte: 9 })).toEqual({
      path: "a",
      encoding: "utf8",
      from: "end",
      limit: 5,
      lineNumbers: true,
      beforeByte: 9,
    });
    expect(message(schemas.read_file.safeParse({ path: "a", from: "end", offset: 3 }))).toContain("beforeByte");
    expect(schemas.read_file.safeParse({ path: "a", from: "end", lineCharOffset: 3 }).success).toBe(false);
    expect(message(schemas.read_file.safeParse({ path: "a", beforeByte: 3 }))).toContain('needs from "end"');
    expect(schemas.read_file.safeParse({ path: "a", from: "start", beforeByte: 3 }).success).toBe(false);
    expect(schemas.read_file.safeParse({ path: "a", encoding: "base64", from: "end" }).success).toBe(false);
    expect(schemas.read_file.safeParse({ path: "a", from: "start", offset: 2 }).success).toBe(true);
  });

  it("refuses an unknown key with the nearest accepted key and the full list", () => {
    const guideFor = createArgumentGuide(schemas);
    const issuesOf = (result: { error?: { issues: unknown[] } }) => (result.error?.issues ?? []) as ArgumentIssue[];
    expect(nearestKey("before_byte", Object.keys(schemas.read_file.shape))).toBe("beforeByte");
    const tail = guideFor("read_file")(issuesOf(schemas.read_file.safeParse({ path: "a", beforeBytes: 9 }))).message;
    expect(tail).toContain('did you mean "beforeByte"?');
    expect(tail).toContain("read_file accepts:");
    expect(tail).toContain("from");
    const grep = guideFor("grep")(issuesOf(schemas.grep.safeParse({ pattern: "x", zzzzzzzz: 1 })));
    expect(grep.message).toContain("grep accepts:");
    expect(grep.message).toContain("continuationToken");
    expect(grep.recovery).toContain('grep {"pattern"');
  });

  it("defaults grep to a literal search of the workspace with the build-output excludes", () => {
    expect(schemas.grep.parse({ pattern: "x" })).toEqual({
      pattern: "x",
      regex: false,
      ignoreCase: false,
      directory: ".",
      exclude: [...GREP_DEFAULT_EXCLUDE],
      limit: 100,
    });
    expect(GREP_DEFAULT_EXCLUDE).toEqual([
      ".git",
      "node_modules",
      ".wrangler",
      "dist",
      "build",
      "target",
      ".next",
      ".turbo",
      ".cache",
      "coverage",
      "__pycache__",
      ".venv",
    ]);
    expect(schemas.grep.safeParse({ pattern: "a\nb" }).success).toBe(false);
    expect(schemas.grep.safeParse({ pattern: "" }).success).toBe(false);
    expect(schemas.grep.safeParse({ pattern: "x", limit: 1001 }).success).toBe(false);
  });
});

describe("startup defaults", () => {
  it("replace the built-in resource and timeout defaults in published schemas", () => {
    const properties = published("exec_command", { vcpuCount: 4, memSizeMib: 8192, timeoutSeconds: 900 })
      .properties as Record<string, { default: unknown }>;
    expect(properties.vcpuCount?.default).toBe(4);
    expect(properties.memSizeMib?.default).toBe(8192);
    expect(properties.timeoutSeconds?.default).toBe(900);
    expect(
      buildInputSchemas({ vcpuCount: 4, memSizeMib: 8192, timeoutSeconds: 900 }).exec_command.parse({ command: "x" }),
    ).toMatchObject({
      vcpuCount: 4,
      memSizeMib: 8192,
      timeoutSeconds: 900,
      env: {},
      stdin: false,
      maxOutputBytes: 24_576,
      raw: false,
      verbose: false,
    });
  });
});

describe("runtime-enforced constructs", () => {
  it("write_stdin needs nonempty data or closeStdin: true (anyOf)", () => {
    expect(schemas.write_stdin.safeParse({ executionId: "e" }).success).toBe(false);
    expect(schemas.write_stdin.safeParse({ executionId: "e", data: "" }).success).toBe(false);
    expect(schemas.write_stdin.safeParse({ executionId: "e", closeStdin: false }).success).toBe(false);
    expect(schemas.write_stdin.safeParse({ executionId: "e", data: "x" }).success).toBe(true);
    expect(schemas.write_stdin.safeParse({ executionId: "e", closeStdin: true }).success).toBe(true);
  });

  it("list_processes refuses operationId with continuationToken (not)", () => {
    expect(schemas.list_processes.safeParse({ operationId: "o", continuationToken: "t" }).success).toBe(false);
    expect(schemas.list_processes.safeParse({ operationId: "o" }).success).toBe(true);
    expect(schemas.list_processes.safeParse({ continuationToken: "t" }).success).toBe(true);
  });

  it("list_processes refuses operationId with label, and pages a label filter (not)", () => {
    expect(schemas.list_processes.safeParse({ operationId: "o", label: "l" }).success).toBe(false);
    expect(schemas.list_processes.safeParse({ label: "l", continuationToken: "t" }).success).toBe(true);
    expect(schemas.list_processes.safeParse({ label: "l", includeCompleted: true }).success).toBe(true);
  });

  it("exec_command env enforces reserved names, name syntax and maxProperties", () => {
    const parse = (env: Record<string, string>) => schemas.exec_command.safeParse({ command: "x", env }).success;
    expect(parse({ ARCHIL_MCP_INTERNAL_X: "1" })).toBe(false);
    expect(parse({ "1BAD": "1" })).toBe(false);
    expect(parse({ "WITH-DASH": "1" })).toBe(false);
    expect(parse({ ARCHIL_MCP_INTERNALX: "1", _ok: "2" })).toBe(true);
    expect(parse({ PATH: "/x" })).toBe(false);
    expect(parse({ PATHX: "1", MY_PATH: "2", path: "3", BASH_ENV: "4", SHELLOPTS: "xtrace" })).toBe(true);
    expect(schemas.exec_command.safeParse({ command: "x", env: { PATH: "/x" } }).error?.issues).toEqual([
      expect.objectContaining({
        path: ["env"],
        message: "cannot set PATH, which would hide the shared tool directories.",
        params: { recovery: PATH_OVERRIDE_RECOVERY },
      }),
    ]);
    expect(parse(Object.fromEntries(Array.from({ length: 128 }, (_, index) => [`V${index}`, ""])))).toBe(true);
    expect(parse(Object.fromEntries(Array.from({ length: 129 }, (_, index) => [`V${index}`, ""])))).toBe(false);
  });

  it.each([
    ["exec_command", { command: "x", vcpuCount: 33 }],
    ["exec_command", { command: "x", memSizeMib: 255 }],
    ["exec_command", { command: "x", timeoutSeconds: 0 }],
    ["exec_command", { command: "x", timeoutSeconds: 1.5 }],
    ["exec_command", { command: "x", maxOutputBytes: 3 }],
    ["exec_command", { command: "" }],
    ["read_process", { executionId: "e", waitSeconds: 61 }],
    ["read_process", { executionId: "e", knownStateVersion: 1 }],
    ["write_file", { path: "a", content: "", mode: 512 }],
    ["write_file", { path: "a", content: "", encoding: "hex" }],
    ["list_processes", { limit: 101 }],
    ["list_files", { limit: 1001 }],
    ["read_file", { path: "a", encoding: "base64", offset: 1 }],
    ["read_file", { path: "a", encoding: "base64", lineNumbers: false }],
    ["read_file", { path: "a", offset: 0 }],
    ["edit_file", { path: "a", edits: [] }],
    ["edit_file", { path: "a", edits: [{ oldText: "", newText: "x" }] }],
    ["edit_file", { path: "a", edits: [{ oldText: "x", newText: "y", extra: 1 }] }],
    ["list_files", { exclude: "node_modules" }],
    ["glob", { pattern: "*", limit: 0 }],
  ] as const)("%s rejects %j", (name, input) => {
    expect(schemas[name].safeParse(input).success).toBe(false);
  });
});

describe("file tool defaults", () => {
  it("page listings at 200 entries and exclude .git and node_modules", () => {
    expect(schemas.list_files.parse({})).toMatchObject({ limit: 200, exclude: [".git", "node_modules"] });
    expect(schemas.glob.parse({ pattern: "*" })).toMatchObject({ limit: 200, exclude: [".git", "node_modules"] });
    expect(schemas.glob.parse({ pattern: "*", exclude: [] }).exclude).toEqual([]);
  });

  it("leave read_file's line range and edit_file's mode to the handlers, which choose them from the file", () => {
    expect(schemas.read_file.parse({ path: "a" })).toEqual({ path: "a", encoding: "utf8" });
    expect(schemas.edit_file.parse({ path: "a", edits: [{ oldText: "x", newText: "" }] })).toEqual({
      path: "a",
      edits: [{ oldText: "x", newText: "", replaceAll: false }],
      checkoutWaitSeconds: 0,
    });
  });

  it("say in every file path description that paths resolve from /mnt/archil", () => {
    for (const name of ["read_file", "write_file", "edit_file", "list_files", "stat_file"] as const) {
      const path = (published(name).properties as Record<string, JsonObject>).path;
      expect(String(path?.description), name).toContain("relative to /mnt/archil");
    }
    const directory = (published("glob").properties as Record<string, JsonObject>).directory;
    expect(String(directory?.description)).toContain("resolved from /mnt/archil");
  });
});

describe("output schemas", () => {
  it("accept the domain error result for every tool", () => {
    const error = new DomainError("NOT_DIRECTORY", "x is an object.", { context: { path: "/mnt/archil/x" } }).result();
    for (const name of TOOL_NAMES) expect(OUTPUT_SCHEMAS[name].safeParse(error).success).toBe(true);
  });
});

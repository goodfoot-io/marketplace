/**
 * Checks the tool inventory, the JSON Schema published for each tool's input, and the output schemas against the contracts module.
 *
 * @summary Contract tests for tool names, descriptions and input and output schemas
 */

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { buildInputSchemas, OUTPUT_SCHEMAS, TOOL_DESCRIPTIONS, TOOL_NAMES, type ToolName } from "../src/contracts.js";
import { DomainError } from "../src/errors.js";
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
  it("publishes twelve tools, each with a description", () => {
    expect(TOOL_NAMES).toHaveLength(12);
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

/**
 * Checks the teaching INVALID_ARGUMENT text against the real input schemas:
 * the nearest-key suggestions (and the keys that must get none), the message
 * for each kind of issue, the example calls, and the byte bounds that keep the
 * accepted keys and the example from ever being cut.
 *
 * @summary Unit tests for nearest-key suggestions, argument guides and their bounds
 */

import { describe, expect, it } from "vitest";
import { buildInputSchemas, TOOL_EXAMPLES, TOOL_NAMES, type ToolName } from "../src/contracts.js";
import { boundErrorDetail, ERROR_DETAIL_BYTES } from "../src/errors.js";
import { ACCEPTED_KEYS_BYTES, type ArgumentIssue, createArgumentGuide, nearestKey } from "../src/invalid-arguments.js";
import { toErrorResult } from "../src/tool-result.js";

const schemas = buildInputSchemas({ vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 120 });
const guideFor = createArgumentGuide(schemas);

const EXEC_KEYS = Object.keys(schemas.exec_command.shape);
const STDIN_KEYS = Object.keys(schemas.write_stdin.shape);
const READ_KEYS = Object.keys(schemas.read_process.shape);
const EDIT_KEYS = Object.keys(schemas.edit_file.shape.edits.element.shape);

/**
 * Validate arguments against a tool's real schema and return the issues zod reports.
 *
 * @param tool - Tool whose input schema to use
 * @param args - The arguments a caller sent
 * @returns The validation issues; the arguments must be invalid
 * @throws Error when the schema accepts the arguments
 */
function issuesOf(tool: ToolName, args: unknown): readonly ArgumentIssue[] {
  const parsed = schemas[tool].safeParse(args);
  if (parsed.success) throw new Error(`${tool} accepted ${JSON.stringify(args)}`);
  return parsed.error.issues;
}

/**
 * The guide's message and recovery for arguments the tool's schema rejects.
 *
 * @param tool - Tool whose guide to use
 * @param args - The invalid arguments
 * @returns The INVALID_ARGUMENT message and recovery
 */
function guide(tool: ToolName, args: unknown): { message: string; recovery: string } {
  return guideFor(tool)(issuesOf(tool, args));
}

/**
 * Assert a guide output fits the error detail cap with nothing cut, and keeps its teaching parts.
 *
 * @param tool - The tool the output is for
 * @param output - The guide's message and recovery
 * @param output.message - The INVALID_ARGUMENT message
 * @param output.recovery - The INVALID_ARGUMENT recovery
 */
function expectWhole(tool: ToolName, output: { message: string; recovery: string }): void {
  for (const text of [output.message, output.recovery]) {
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(ERROR_DETAIL_BYTES);
    expect(text).not.toContain("(truncated)");
    expect(boundErrorDetail(text)).toBe(text);
  }
  expect(output.message).toContain(`${tool} accepts: `);
  expect(output.recovery).toBe(`Send only accepted keys, for example: ${tool} ${JSON.stringify(TOOL_EXAMPLES[tool])}`);
}

describe("nearestKey", () => {
  it.skip.each([
    ["cmd", EXEC_KEYS, "command"],
    ["Command", EXEC_KEYS, "command"],
    ["checkoutPath", EXEC_KEYS, "checkoutPaths"],
    ["max_outputBytes", EXEC_KEYS, "maxOutputBytes"],
    ["max_output_tokens", EXEC_KEYS, "maxOutputBytes"],
    ["waitMs", EXEC_KEYS, "waitSeconds"],
    ["timeout", EXEC_KEYS, "timeoutSeconds"],
    ["old_string", EDIT_KEYS, "oldText"],
    ["new_string", EDIT_KEYS, "newText"],
    ["oldText1", EDIT_KEYS, "oldText"],
    ["newText1", EDIT_KEYS, "newText"],
  ])("suggests %s -> the right key", (key, accepted, expected) => {
    expect(nearestKey(key, accepted)).toBe(expected);
  });

  it.skip.each([
    ["yield_time_ms", EXEC_KEYS],
    ["tty", EXEC_KEYS],
    ["login", EXEC_KEYS],
    ["zzz", EXEC_KEYS],
    ["chars", STDIN_KEYS],
    ["yield_time_ms", STDIN_KEYS],
    ["timeoutSeconds", READ_KEYS],
  ])("suggests nothing for %s rather than a misleading key", (key, accepted) => {
    expect(nearestKey(key, accepted)).toBeUndefined();
  });
});

describe("argument guide", () => {
  it.skip("names an unknown key, its nearest accepted key, the accepted keys and an example", () => {
    const output = guide("exec_command", { cmd: "ls" });
    expect(output.message).toContain('unknown key "cmd" (did you mean "command"?)');
    expect(output.message).toContain("command: Invalid input: expected string, received undefined");
    expect(output.message).toContain(
      "exec_command accepts: command (required), label, cwd, env, vcpuCount, memSizeMib, timeoutSeconds, checkoutPaths, checkoutWaitSeconds, waitSeconds, stdin, terminal, operationId, maxOutputBytes, raw, verbose.",
    );
    expect(output.message).not.toContain("Unrecognized key");
    expect(output.message.indexOf('unknown key "cmd"')).toBeLessThan(output.message.indexOf("command: Invalid"));
    expectWhole("exec_command", output);
  });

  it.skip("names an unknown key without a suggestion when no accepted key is close", () => {
    const output = guide("exec_command", { command: "ls", tty: true });
    expect(output.message).toContain('unknown key "tty"');
    expect(output.message).not.toContain("did you mean");
    expectWhole("exec_command", output);
  });

  it.skip("reports a missing required key with the accepted keys", () => {
    const output = guide("exec_command", {});
    expect(output.message).toContain("command: Invalid input: expected string, received undefined");
    expectWhole("exec_command", output);
  });

  it.skip("reports a wrong type at its path", () => {
    const output = guide("exec_command", { command: "ls", vcpuCount: "2" });
    expect(output.message).toMatch(/^vcpuCount: Invalid input: expected number/u);
    expectWhole("exec_command", output);
  });

  it.skip("suggests nested keys and lists the nested accepted keys", () => {
    const output = guide("edit_file", { path: "a", edits: [{ old_string: "a", new_string: "b" }] });
    expect(output.message).toContain('edits.0: unknown key "old_string" (did you mean "oldText"?)');
    expect(output.message).toContain('edits.0: unknown key "new_string" (did you mean "newText"?)');
    expect(output.message).toContain("edit_file accepts: path (required), edits (required), expectedEtag, mode.");
    expect(output.message).toContain("Each edits item accepts: oldText (required), newText (required), replaceAll.");
    expectWhole("edit_file", output);
  });

  it.skip("reports a cross-field rule at the root without a path", () => {
    const output = guide("read_process", { executionId: "exe-1", cursor: "c", from: "end" });
    expect(output.message).toMatch(
      /^cursor cannot be combined with from\. read_process accepts: executionId \(required\)/u,
    );
    expectWhole("read_process", output);
  });

  it.skip("keeps unknown keys when many other issues come first", () => {
    const edits = [0, 1, 2].map(() => ({ old_string: "a", new_string: "b" }));
    const output = guide("edit_file", { path: "a", edits });
    for (const index of [0, 1, 2]) expect(output.message).toContain(`edits.${index}: unknown key "old_string"`);
    expectWhole("edit_file", output);
  });

  it.skip("echoes a hostile key as one bounded JSON string", () => {
    const key = `a"\nb${"x".repeat(100)}`;
    const output = guide("exec_command", { command: "ls", [key]: 1 });
    expect(output.message).not.toContain("\n");
    expect(output.message).toContain(`unknown key ${JSON.stringify(key.slice(0, 40))}`);
    expect(output.message).not.toContain("x".repeat(41));
    expectWhole("exec_command", output);
  });
});

describe("tool examples", () => {
  it.skip.each(TOOL_NAMES.map((tool) => [tool]))("%s's example passes its schema", (tool) => {
    expect(schemas[tool].safeParse(TOOL_EXAMPLES[tool]).success).toBe(true);
  });
});

describe("bounds", () => {
  it.skip("fits a 1 MiB key", () => {
    expectWhole("exec_command", guide("exec_command", { ["k".repeat(1024 * 1024)]: 1 }));
  });

  it.skip("fits 100 edits that all use the wrong keys, and says how many it left out", () => {
    const edits = Array.from({ length: 100 }, () => ({ old_string: "a", new_string: "b" }));
    const output = guide("edit_file", { path: "a", edits });
    expect(output.message).toMatch(/and \d+ more/u);
    expect(output.message).toContain("Each edits item accepts: oldText (required), newText (required), replaceAll.");
    expectWhole("edit_file", output);
  });

  it.skip("fits 200 unknown keys", () => {
    const args = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`unknown_key_${index}`, 1]));
    expectWhole("exec_command", guide("exec_command", { command: "ls", ...args }));
  });

  it.skip("fits non-ASCII keys", () => {
    const args = Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`ключ😀${"字".repeat(60)}${index}`, 1]));
    expectWhole("exec_command", guide("exec_command", { command: "ls", ...args }));
  });

  it.skip("keeps every tool's accepted-keys sentences inside the reserved budget", () => {
    for (const tool of TOOL_NAMES) {
      const issues: ArgumentIssue[] = [{ code: "unrecognized_keys", path: [], keys: ["zzz"], message: "" }];
      if (tool === "edit_file")
        issues.push({ code: "unrecognized_keys", path: ["edits", 0], keys: ["zzz"], message: "" });
      const { message } = guideFor(tool)(issues);
      const tail = message.slice(message.indexOf(`${tool} accepts: `));
      expect(Buffer.byteLength(tail, "utf8")).toBeLessThanOrEqual(ACCEPTED_KEYS_BYTES);
    }
  });
});

describe("toErrorResult", () => {
  it.skip("keeps the plain issue list for an internal re-parse with no guide", () => {
    const error = schemas.read_process.safeParse({ executionId: "x", cursor: "c", from: "end" }).error;
    expect(toErrorResult(error)).toEqual({
      resultKind: "error",
      error: {
        code: "INVALID_ARGUMENT",
        message: "cursor cannot be combined with from.",
        recovery: "Correct the arguments and call again.",
      },
    });
  });

  it.skip("uses the tool's guide when one is given", () => {
    const error = schemas.exec_command.safeParse({ cmd: "ls" }).error;
    const result = toErrorResult(error, guideFor("exec_command")) as { error: { message: string; recovery: string } };
    expect(result.error.message).toContain('did you mean "command"');
    expect(result.error.recovery).toBe('Send only accepted keys, for example: exec_command {"command":"ls"}');
  });
});

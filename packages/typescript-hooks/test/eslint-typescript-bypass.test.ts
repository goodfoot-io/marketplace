/**
 * Tests for the ESLint/TypeScript/Biome bypass prevention hook.
 */

import { Logger, type PreToolUseInput } from "@goodfoot/agent-hooks/claude-code";
import { describe, expect, it } from "vitest";
import hook from "../src/eslint-typescript-bypass.js";

// Logger is silent by default (no stdout/stderr output)
const logger = new Logger();

// Build pattern strings dynamically to avoid self-matching
const ESLINT = "eslint";
const DISABLE = "disable";
const TS = "ts";
const IGNORE = "ignore";
const NOCHECK = "nocheck";
const AS = "as";
const ANY = "any";
const BIOME = "biome";

describe("ESLint/TypeScript/Biome Bypass Prevention Hook", () => {
  it("exports a valid hook function", () => {
    expect(hook).toBeDefined();
    expect(typeof hook).toBe("function");
  });

  it("has correct eventName metadata", () => {
    expect(hook.eventName).toBe("PreToolUse");
  });

  it("has correct matcher metadata", () => {
    expect(hook.matcher).toBe("Write|Edit|MultiEdit");
  });

  it("has correct timeout metadata", () => {
    expect(hook.timeout).toBe(10000);
  });

  describe("Lint and format suppressions", () => {
    const input = {
      session_id: "test",
      tool_use_id: "call",
      transcript_path: "/test/transcript.jsonl",
      cwd: "/test",
      hook_event_name: "PreToolUse",
    } as const;

    it.each([
      [`/* ${ESLINT}-${DISABLE}-next-line no-debugger */`, "ESLint"],
      [`/* ${BIOME}-${IGNORE}-all lint/suspicious/noDebugger: reason */`, "Biome"],
      ["// oxlint-disable no-debugger", "Oxlint"],
      ["debugger; // oxlint-disable-line no-debugger", "Oxlint"],
      ["/* oxlint-disable-next-line no-debugger */", "Oxlint"],
      ["/* oxlint-disable*/", "Oxlint"],
      ["// oxfmt-ignore", "Oxfmt"],
      ["const element = <>{/* oxfmt-ignore */}<span /></>;", "Oxfmt"],
      ["/* prettier-ignore */", "Oxfmt"],
      ["// deno-lint-ignore no-debugger", "Deno"],
      ["// deno-lint-ignore-file", "Deno"],
    ])("denies %s", async (content, tool) => {
      const result = await hook(
        { ...input, tool_name: "Write", tool_input: { file_path: "/test/file.tsx", content } },
        { logger },
      );
      expect(result).toMatchObject({
        stdout: {
          hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: expect.stringContaining(tool) },
        },
      });
    });

    it.each([
      [`// ${ESLINT}-${DISABLE}-next-line no-console`, `// ${ESLINT}-${DISABLE}-next-line`, "deny"],
      [`// ${BIOME}-${IGNORE} lint/suspicious/noDebugger: reason`, `// ${BIOME}-${IGNORE} lint: reason`, "deny"],
      ["/* notes", "/* oxlint-disable no-debugger", "deny"],
      ["/* notes", "/* oxlint-disable", "deny"],
      ["// oxlint-disable no-console", "// oxlint-disable", "deny"],
      ["// oxlint-disable no-console", "// oxlint-disable no-console, no-debugger", "deny"],
      ["// oxfmt-ignore\nconst a = 1;", "// oxfmt-ignore\nconst a = 1;\n// oxfmt-ignore\nconst b = 2;", "deny"],
      ["// deno-lint-ignore-file no-debugger", "// deno-lint-ignore-file", "deny"],
      ["// oxlint-disable no-console -- old reason", "// oxlint-disable no-console -- new reason", "allow"],
      [`/* ${ESLINT}-${DISABLE} no-debugger, no-alert */`, `/* ${ESLINT}-${DISABLE} no-alert, no-debugger */`, "allow"],
      [
        `// ${BIOME}-${IGNORE} lint/suspicious/noDebugger: old`,
        `// ${BIOME}-${IGNORE} lint/suspicious/noDebugger: new`,
        "allow",
      ],
      ["// deno-lint-ignore no-debugger -- old", "// deno-lint-ignore no-debugger -- new", "allow"],
      ["/* oxfmt-ignore */\nconst a = 1;", "const a = 2;", "allow"],
      ["", "// oxlint-enable no-console\n// oxlint-disable-typo", "allow"],
    ])("compares old and new directives %j -> %j", async (old_string, new_string, permissionDecision) => {
      const result = await hook(
        { ...input, tool_name: "Edit", tool_input: { file_path: "/test/file.ts", old_string, new_string } },
        { logger },
      );
      expect(result).toMatchObject({ stdout: { hookSpecificOutput: { permissionDecision } } });
    });

    it("compares each MultiEdit separately", async () => {
      const result = await hook(
        {
          ...input,
          tool_name: "MultiEdit",
          tool_input: {
            file_path: "/test/file.ts",
            edits: [
              { old_string: "// deno-lint-ignore no-debugger\ndebugger;", new_string: "const a = 1;" },
              { old_string: "debugger;", new_string: "// deno-lint-ignore no-debugger\ndebugger;" },
            ],
          },
        },
        { logger },
      );
      expect(result).toMatchObject({ stdout: { hookSpecificOutput: { permissionDecision: "deny" } } });
    });
  });

  describe("Write operations", () => {
    it("allows TypeScript file without bypass patterns", async () => {
      const mockInput: PreToolUseInput = {
        session_id: "test",
        tool_use_id: "call",
        transcript_path: "/test/transcript.jsonl",
        cwd: "/test",
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: {
          file_path: "/test/file.ts",
          content: 'const foo: string = "bar";',
        },
      };

      const result = await hook(mockInput, { logger });

      expect(result).toMatchObject({ stdout: { hookSpecificOutput: { permissionDecision: "allow" } } });
    });

    it(`denies file with ${ESLINT}-${DISABLE} comment`, async () => {
      const mockInput: PreToolUseInput = {
        session_id: "test",
        tool_use_id: "call",
        transcript_path: "/test/transcript.jsonl",
        cwd: "/test",
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: {
          file_path: "/test/file.ts",
          content: `// ${ESLINT}-${DISABLE}-next-line\nconst foo = "bar";`,
        },
      };

      const result = await hook(mockInput, { logger });

      expect(result).toMatchObject({ stdout: { hookSpecificOutput: { permissionDecision: "deny" } } });
    });

    it(`denies file with @${TS}-${IGNORE} comment`, async () => {
      const mockInput: PreToolUseInput = {
        session_id: "test",
        tool_use_id: "call",
        transcript_path: "/test/transcript.jsonl",
        cwd: "/test",
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: {
          file_path: "/test/file.ts",
          content: `// @${TS}-${IGNORE}\nconst foo: string = 123;`,
        },
      };

      const result = await hook(mockInput, { logger });

      expect(result).toMatchObject({ stdout: { hookSpecificOutput: { permissionDecision: "deny" } } });
    });

    it(`denies file with @${TS}-${NOCHECK} comment`, async () => {
      const mockInput: PreToolUseInput = {
        session_id: "test",
        tool_use_id: "call",
        transcript_path: "/test/transcript.jsonl",
        cwd: "/test",
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: {
          file_path: "/test/file.ts",
          content: `// @${TS}-${NOCHECK}\nconst foo = "bar";`,
        },
      };

      const result = await hook(mockInput, { logger });

      expect(result).toMatchObject({ stdout: { hookSpecificOutput: { permissionDecision: "deny" } } });
    });

    it(`denies file with '${AS} ${ANY}' cast`, async () => {
      const mockInput: PreToolUseInput = {
        session_id: "test",
        tool_use_id: "call",
        transcript_path: "/test/transcript.jsonl",
        cwd: "/test",
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: {
          file_path: "/test/file.ts",
          content: `const foo = something ${AS} ${ANY};`,
        },
      };

      const result = await hook(mockInput, { logger });

      expect(result).toMatchObject({ stdout: { hookSpecificOutput: { permissionDecision: "deny" } } });
    });

    it(`denies file with ${BIOME}-${IGNORE} comment`, async () => {
      const mockInput: PreToolUseInput = {
        session_id: "test",
        tool_use_id: "call",
        transcript_path: "/test/transcript.jsonl",
        cwd: "/test",
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: {
          file_path: "/test/file.ts",
          content: `// ${BIOME}-${IGNORE} lint/suspicious\nconst foo = "bar";`,
        },
      };

      const result = await hook(mockInput, { logger });

      expect(result).toMatchObject({ stdout: { hookSpecificOutput: { permissionDecision: "deny" } } });
    });
  });

  describe("Edit operations", () => {
    it("allows edit that does not add bypass patterns", async () => {
      const mockInput: PreToolUseInput = {
        session_id: "test",
        tool_use_id: "call",
        transcript_path: "/test/transcript.jsonl",
        cwd: "/test",
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        tool_input: {
          file_path: "/test/file.ts",
          old_string: 'const foo = "old";',
          new_string: 'const foo = "new";',
        },
      };

      const result = await hook(mockInput, { logger });

      expect(result).toMatchObject({ stdout: { hookSpecificOutput: { permissionDecision: "allow" } } });
    });

    it("allows edit that removes a bypass pattern", async () => {
      const mockInput: PreToolUseInput = {
        session_id: "test",
        tool_use_id: "call",
        transcript_path: "/test/transcript.jsonl",
        cwd: "/test",
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        tool_input: {
          file_path: "/test/file.ts",
          old_string: `// @${TS}-${IGNORE}\nconst foo = "bar";`,
          new_string: 'const foo: string = "bar";',
        },
      };

      const result = await hook(mockInput, { logger });

      expect(result).toMatchObject({ stdout: { hookSpecificOutput: { permissionDecision: "allow" } } });
    });

    it("denies edit that adds a bypass pattern", async () => {
      const mockInput: PreToolUseInput = {
        session_id: "test",
        tool_use_id: "call",
        transcript_path: "/test/transcript.jsonl",
        cwd: "/test",
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        tool_input: {
          file_path: "/test/file.ts",
          old_string: "const foo: string = 123;",
          new_string: `// @${TS}-${IGNORE}\nconst foo: string = 123;`,
        },
      };

      const result = await hook(mockInput, { logger });

      expect(result).toMatchObject({ stdout: { hookSpecificOutput: { permissionDecision: "deny" } } });
    });

    it("allows edit that keeps existing bypass pattern", async () => {
      const mockInput: PreToolUseInput = {
        session_id: "test",
        tool_use_id: "call",
        transcript_path: "/test/transcript.jsonl",
        cwd: "/test",
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        tool_input: {
          file_path: "/test/file.ts",
          old_string: `// @${TS}-${IGNORE}\nconst foo = "old";`,
          new_string: `// @${TS}-${IGNORE}\nconst foo = "new";`,
        },
      };

      const result = await hook(mockInput, { logger });

      expect(result).toMatchObject({ stdout: { hookSpecificOutput: { permissionDecision: "allow" } } });
    });
  });

  describe("Non-JS/TS files", () => {
    it("allows bypass patterns in markdown files", async () => {
      const mockInput: PreToolUseInput = {
        session_id: "test",
        tool_use_id: "call",
        transcript_path: "/test/transcript.jsonl",
        cwd: "/test",
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: {
          file_path: "/test/file.md",
          content: `# Example\n\`\`\`ts\n// @${TS}-${IGNORE}\nconst foo = "bar";\n\`\`\``,
        },
      };

      const result = await hook(mockInput, { logger });

      expect(result).toMatchObject({ stdout: { hookSpecificOutput: { permissionDecision: "allow" } } });
    });

    it("allows bypass patterns in JSON files", async () => {
      const mockInput: PreToolUseInput = {
        session_id: "test",
        tool_use_id: "call",
        transcript_path: "/test/transcript.jsonl",
        cwd: "/test",
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: {
          file_path: "/test/file.json",
          content: `{"comment": "// @${TS}-${IGNORE}"}`,
        },
      };

      const result = await hook(mockInput, { logger });

      expect(result).toMatchObject({ stdout: { hookSpecificOutput: { permissionDecision: "allow" } } });
    });
  });
});

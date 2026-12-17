/**
 * The two protocol eras side by side through `serveMcp`: a 2025-era
 * `initialize` advertises exactly the capabilities 2.4.0 did, in the same key
 * order; a 2026-07-28 client discovers both the Tasks and the Skills
 * extensions; and a modern client that does not declare tasks gets the same
 * content, `isError` and progress from every tool as a legacy client.
 *
 * @summary Era parity and extension discovery for the stdio server's two protocol eras
 */

import type { Client } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolName } from "../src/contracts.js";
import { PROGRESS_DELAY_MS } from "../src/server.js";
import { BUNDLED_SKILL_URI } from "../src/skills.js";
import { FakeProcess, type Harness } from "./support/fakes.js";
import { normalizeNoise, startLegacySession } from "./support/legacy-session.js";
import { closeConnections, connectServer, initializeRequest } from "./support/mcp.js";

afterEach(closeConnections);

interface ToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

describe("capabilities", () => {
  it("advertise to a 2025-era client exactly what 2.4.0 did, in the same key order", async () => {
    const session = await startLegacySession();
    try {
      session.io.write(initializeRequest(1));
      const response = JSON.parse((await session.io.next(1)).at(-1) ?? "{}") as {
        result?: { capabilities?: unknown };
      };
      // Serialized, so key order is compared as well as content.
      expect(JSON.stringify(response.result?.capabilities)).toBe(
        JSON.stringify({
          tools: { listChanged: true },
          resources: { listChanged: true },
          extensions: { "io.modelcontextprotocol/skills": { directoryRead: true } },
        }),
      );
    } finally {
      await session.close();
    }
  });

  it("include both the Tasks and the Skills extensions for a 2026-07-28 client", async () => {
    const { client } = await connectServer({ era: "modern" });
    expect(client.getServerCapabilities()?.extensions).toEqual({
      "io.modelcontextprotocol/tasks": {},
      "io.modelcontextprotocol/skills": { directoryRead: true },
    });
  });

  it("serve skills/list and skills/get to a modern client that declares tasks", async () => {
    const { client } = await connectServer({ era: "modern", declareTasks: true });
    const skills = new SkillsClient(client);
    const listing = await skills.list();
    expect(listing.skills.map((skill) => skill.uri)).toEqual([BUNDLED_SKILL_URI]);
    expect((await skills.get(BUNDLED_SKILL_URI)).skill).toEqual(listing.skills[0]);
  });
});

// Arguments for one call of each tool. The execution tools act on the
// execution `exec_command` started first in the same session.
const CALLS: readonly (readonly [ToolName, (executionId: string) => Record<string, unknown>])[] = [
  ["exec_command", () => ({ command: "echo ok", timeoutSeconds: 60 })],
  ["read_process", (executionId) => ({ executionId, until: "exit" })],
  ["write_stdin", (executionId) => ({ executionId, data: "x" })],
  ["terminate_process", (executionId) => ({ executionId })],
  ["list_processes", () => ({})],
  ["read_file", () => ({ path: "notes.txt" })],
  ["write_file", () => ({ path: "notes.txt", content: "x" })],
  ["edit_file", () => ({ path: "notes.txt", edits: [{ oldText: "a", newText: "b" }] })],
  ["list_files", () => ({ path: "/mnt/archil" })],
  ["stat_file", () => ({ path: "/mnt/archil" })],
  ["glob", () => ({ pattern: "**/*.ts" })],
];

/**
 * Start one execution, then call `name` with its arguments.
 *
 * @param client - Connected client of either era
 * @param name - Tool to call after the execution has finished
 * @param args - Builds the tool's arguments from the execution ID
 * @returns The tool's content and `isError`, with execution IDs and elapsed seconds normalized
 */
async function callAfterExecution(
  client: Client,
  name: ToolName,
  args: (executionId: string) => Record<string, unknown>,
): Promise<{ text: string; isError: boolean | undefined }> {
  const started = (await client.callTool({ name: "exec_command", arguments: { command: "true" } })) as ToolResult;
  const executionId = /^Execution: (\S+)/u.exec(started.content[0]?.text ?? "")?.[1] ?? "";
  const result = (await client.callTool({ name, arguments: args(executionId) })) as ToolResult;
  expect(result.content).toHaveLength(1);
  const [text] = normalizeNoise([started.content[0]?.text ?? "", result.content[0]?.text ?? ""]).slice(1);
  return { text: text ?? "", isError: result.isError };
}

describe("a modern client that does not declare tasks", () => {
  it.each(CALLS)("gets the same %s content and isError as a legacy client", async (name, args) => {
    const legacy = await connectServer({ era: "legacy" });
    const modern = await connectServer({ era: "modern" });
    expect(await callAfterExecution(modern.client, name, args)).toEqual(
      await callAfterExecution(legacy.client, name, args),
    );
  });

  it("receives the same progress notifications as a legacy client", async () => {
    const slow = (harness: Harness) => {
      harness.serverless.onStart = () =>
        new FakeProcess()
          .emit("stdout", "done\n")
          .finishLater({ status: "completed", exitCode: 0, reason: null }, PROGRESS_DELAY_MS + 400);
    };
    const progress = async (era: "legacy" | "modern") => {
      const { client, harness } = await connectServer({ era });
      slow(harness);
      const updates: { progress: number; message?: string }[] = [];
      const result = (await client.callTool(
        { name: "exec_command", arguments: { command: "sleep 1\necho done", timeoutSeconds: 60 } },
        { onprogress: (update) => updates.push(update) },
      )) as ToolResult;
      expect(result.isError).toBeUndefined();
      return updates[0];
    };
    const expected = { progress: 1, message: "$ sleep 1…" };
    expect(await progress("legacy")).toMatchObject(expected);
    expect(await progress("modern")).toMatchObject(expected);
  });
});

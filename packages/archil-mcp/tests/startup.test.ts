/**
 * `openObjectAccess` and the runtime's preparation gate against an
 * in-process control service and object API: the two access checks run at
 * the same time, both must pass, and when both fail the control-service
 * failure is the one reported. The gate keeps a definitive failure, retries a
 * transient one, and never contacts Archil before it is started.
 *
 * @summary Unit tests of the concurrent access checks and the background preparation gate
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ArchilConnection, parseConfig, type ServerConfig } from "../src/config.js";
import { DomainError } from "../src/errors.js";
import { openObjectAccess, openRuntime, type Runtime, StartupError } from "../src/startup.js";
import { FakeS3 } from "./helpers/fake-s3.js";

let server: FakeS3;
/** Order in which the fake saw each check start and the control check answer. */
let timeline: string[];

beforeEach(async () => {
  server = new FakeS3();
  timeline = [];
  await server.start();
});
const scratch: string[] = [];
afterEach(async () => {
  await server.stop();
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function connection(): ArchilConnection {
  return {
    apiKey: "key-test",
    diskId: server.diskId,
    region: "aws-us-east-1",
    controlBaseUrl: server.baseUrl,
    baseUrlOverride: server.baseUrl,
    s3BaseUrl: server.baseUrl,
  };
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

/**
 * Answer the control service's disk lookup after `delayMs`, and the object
 * listing with `objectStatus` (or the fake's normal listing when null).
 *
 * @param control - Status and body for `GET /api/disks/<id>`
 * @param control.status - HTTP status of the control answer
 * @param control.body - JSON body of the control answer
 * @param objectStatus - Status for the object listing, or null to let the fake answer
 * @param delayMs - How long the control answer is held back
 */
function serve(control: { status: number; body: unknown }, objectStatus: number | null, delayMs = 200): void {
  server.intercept = (_request, response, recorded) => {
    if (recorded.path.startsWith("/api/disks/")) {
      timeline.push("control:start");
      setTimeout(() => {
        timeline.push("control:answer");
        json(response, control.status, control.body);
      }, delayMs);
      return true;
    }
    timeline.push("objects:start");
    if (objectStatus === null) return false;
    response.writeHead(objectStatus, { "content-type": "application/xml" });
    response.end("<Error><Code>AccessDenied</Code><Message>denied</Message></Error>");
    return true;
  };
}

async function failure(): Promise<StartupError> {
  try {
    await openObjectAccess(connection());
  } catch (error) {
    if (error instanceof StartupError) return error;
    throw error;
  }
  throw new Error("expected openObjectAccess to fail");
}

describe("openObjectAccess", () => {
  it("starts the object check before the control check answers", async () => {
    serve({ status: 401, body: { success: false, error: "unauthorized" } }, 403);
    await failure();
    expect(timeline.indexOf("objects:start")).toBeGreaterThanOrEqual(0);
    expect(timeline.indexOf("objects:start")).toBeLessThan(timeline.indexOf("control:answer"));
  });

  it("reports a rejected key ahead of an object failure that arrives first", async () => {
    serve({ status: 401, body: { success: false, error: "unauthorized" } }, 403);
    const error = await failure();
    expect(error.message).toMatch(/rejected the API key in aws-us-east-1/u);
  });

  it("reports an unknown disk from the control service", async () => {
    serve({ status: 404, body: { success: false, error: "not found" } }, null);
    const error = await failure();
    expect(error.message).toMatch(new RegExp(`disk ${server.diskId} was not found`, "u"));
  });

  it("reports the object failure when the control check passes", async () => {
    serve(
      { status: 200, body: { success: true, data: { id: server.diskId, name: "d", region: "aws-us-east-1" } } },
      403,
      0,
    );
    const error = await failure();
    expect(error.message).toMatch(/object service denied access/u);
  });

  it("returns the object client when both checks pass", async () => {
    serve(
      { status: 200, body: { success: true, data: { id: server.diskId, name: "d", region: "aws-us-east-1" } } },
      null,
      0,
    );
    const objects = await openObjectAccess(connection());
    expect(objects).toBeDefined();
    expect(timeline).toContain("objects:start");
  });
});

function serverConfig(): ServerConfig {
  const directory = mkdtempSync(join(tmpdir(), "archil-mcp-startup-"));
  scratch.push(directory);
  const parsed = parseConfig(
    [
      `--disk-id=${server.diskId}`,
      `--state-dir=${join(directory, "state")}`,
      `--spool-dir=${directory}`,
      "--no-env-file",
    ],
    { ARCHIL_API_KEY: "key-test", HOME: directory },
    directory,
  );
  return { ...parsed, ...connection() };
}

async function rejection(runtime: Runtime): Promise<DomainError> {
  try {
    await runtime.backend();
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("expected the backend to be unavailable");
}

const DISK = { success: true, data: { id: "dsk-test", name: "d", region: "aws-us-east-1" } };

describe("openRuntime preparation gate", () => {
  it("contacts nothing until prepared, then checks in the background", async () => {
    serve({ status: 200, body: DISK }, null, 0);
    const runtime = await openRuntime(serverConfig(), "shell");
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(server.requests).toHaveLength(0);
      runtime.prepare();
      const deadline = Date.now() + 5000;
      // The two checks start together in either order, so wait for both.
      while (!(timeline.includes("objects:start") && timeline.includes("control:start")) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(timeline).toEqual(expect.arrayContaining(["control:start", "objects:start"]));
      const { manager, files } = await runtime.backend();
      expect(manager).toBeDefined();
      expect(files).toBeDefined();
    } finally {
      expect(await runtime.close(1000)).toBe(0);
    }
  });

  it("lets a write refused by a checkout ask the execution manager who holds it", async () => {
    serve({ status: 200, body: DISK }, null, 0);
    const runtime = await openRuntime(serverConfig(), "shell");
    try {
      runtime.prepare();
      const { manager, files } = await runtime.backend();
      const asked: (readonly string[])[] = [];
      const describe = manager.describeHolders.bind(manager);
      manager.describeHolders = async (paths) => {
        asked.push(paths);
        return describe(paths);
      };
      const control = server.intercept;
      server.intercept = (request, response, recorded) => {
        if (recorded.method !== "PUT") return control?.(request, response, recorded) ?? false;
        response.writeHead(409, { "content-type": "application/xml" });
        response.end(
          "<Error><Code>OperationAborted</Code><Message>another client holds a write delegation</Message></Error>",
        );
        return true;
      };
      const error = await files
        .writeFile({ path: "proj/a.txt", content: "x", encoding: "utf8", mode: 420 })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe("DELEGATION_CONFLICT");
      expect((error as DomainError).message).toMatch(/^"proj\/a\.txt" is checked out by /u);
      expect(asked).toEqual([["/mnt/archil/proj/a.txt"]]);
    } finally {
      await runtime.close(1000);
    }
  });

  it("keeps a definitive failure without checking again", async () => {
    serve({ status: 401, body: { success: false, error: "unauthorized" } }, null, 0);
    const runtime = await openRuntime(serverConfig(), "shell");
    try {
      const first = await rejection(runtime);
      expect(first.code).toBe("PROVIDER_REJECTED");
      expect(first.message).toMatch(/rejected the API key in aws-us-east-1/u);
      expect(first.recovery).toMatch(/restart the server/u);
      const seen = server.requests.length;
      expect(await rejection(runtime)).toBe(first);
      expect(server.requests).toHaveLength(seen);
    } finally {
      await runtime.close(1000);
    }
  });

  it("checks again after a transient failure", async () => {
    let control = { status: 500, body: { success: false, error: "unavailable" } as unknown };
    server.intercept = (_request, response, recorded) => {
      if (!recorded.path.startsWith("/api/disks/")) return false;
      json(response, control.status, control.body);
      return true;
    };
    const runtime = await openRuntime(serverConfig(), "shell");
    try {
      const first = await rejection(runtime);
      expect(first.code).toBe("RESOURCE_UNAVAILABLE");
      expect(first.message).toMatch(/could not verify disk dsk-test/u);
      control = { status: 200, body: DISK };
      await expect(runtime.backend()).resolves.toMatchObject({});
    } finally {
      await runtime.close(1000);
    }
  });

  it("releases its ledger on close whether or not it was prepared", async () => {
    const config = serverConfig();
    const unprepared = await openRuntime(config, "shell");
    expect(await unprepared.close(1000)).toBe(0);
    expect(readdirSync(join(config.stateDir, "ledgers"))).toEqual([]);
    const again = await openRuntime(config, "shell");
    await again.close(1000);
  });

  it("records a failed state directory in the diagnostics log before it throws", async () => {
    const base = serverConfig();
    const directory = mkdtempSync(join(tmpdir(), "archil-mcp-startup-"));
    scratch.push(directory);
    const stateDir = join(directory, "not-a-directory");
    writeFileSync(stateDir, "");
    const logFile = join(directory, "diag.jsonl");
    await expect(openRuntime({ ...base, stateDir, logFile }, "server")).rejects.toThrow(StartupError);
    const events = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.map((event) => event.event)).toEqual(["server.starting", "server.start_failed"]);
    expect(events[1]?.reason).toMatch(/not-a-directory/u);
  });
});

/**
 * Exercises the exit-status file path, its parser and the object-API store
 * against a local fake of the disk's S3 view.
 *
 * @summary Unit tests for exit-status file paths, parsing and the object store
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_STATUS_MAX_BYTES, exitStatusPath, ObjectExitStatusStore, parseExitStatus } from "../src/exit-status.js";
import { ObjectClient } from "../src/object-client.js";
import { FakeS3 } from "./helpers/fake-s3.js";

/** The fake answers every object with this last-modified time. */
const FAKE_LAST_MODIFIED = Date.parse("2026-12-09T01:21:33.000Z");
const TOOLS = "/mnt/archil/.tools";
const PREFIX = ".tools/.archil-mcp/exit";

describe("exitStatusPath", () => {
  it("places one file per execution in its instance's directory under the tools directory", () => {
    expect(exitStatusPath(TOOLS, "srv-0123456789abcdef", "exe-0123456789ab-0011223344556677")).toBe(
      "/mnt/archil/.tools/.archil-mcp/exit/srv-0123456789abcdef/exe-0123456789ab-0011223344556677",
    );
  });

  it("refuses IDs that are not a single path segment", () => {
    for (const bad of ["", ".", "..", "a/b", "/a", "a\0b"]) {
      expect(() => exitStatusPath(TOOLS, bad, "exe-1")).toThrow(Error);
      expect(() => exitStatusPath(TOOLS, "srv-1", bad)).toThrow(Error);
    }
  });
});

describe("parseExitStatus", () => {
  it("reads a code and an end time", () => {
    expect(parseExitStatus("0 1765243293\n")).toEqual({ exitCode: 0, endEpochSeconds: 1765243293 });
    expect(parseExitStatus("137 1\n")).toEqual({ exitCode: 137, endEpochSeconds: 1 });
    expect(parseExitStatus("255 0\n")).toEqual({ exitCode: 255, endEpochSeconds: 0 });
  });

  it("reads a code alone, written when the guest had no clock", () => {
    expect(parseExitStatus("0\n")).toEqual({ exitCode: 0, endEpochSeconds: null });
    expect(parseExitStatus("42\n")).toEqual({ exitCode: 42, endEpochSeconds: null });
  });

  it("rejects a truncated file", () => {
    for (const truncated of ["", "0", "1", "12", "0 ", "0 1765", "0 1765243293"])
      expect(parseExitStatus(truncated)).toBeNull();
  });

  it("rejects garbage", () => {
    for (const garbage of [
      "abc\n",
      "\n",
      "256\n",
      "-1\n",
      "01\n",
      "1.5\n",
      " 0\n",
      "0 x\n",
      "0  1\n",
      "0 01\n",
      "0 1 2\n",
      "0 1\n\n",
      "0\r\n",
      "0 1234567890123\n",
      "٣\n",
    ])
      expect(parseExitStatus(garbage), JSON.stringify(garbage)).toBeNull();
  });
});

describe("ObjectExitStatusStore", () => {
  let s3: FakeS3;
  let objects: ObjectClient;
  beforeEach(async () => {
    s3 = new FakeS3();
    await s3.start();
    objects = new ObjectClient({ baseUrl: s3.baseUrl, diskId: s3.diskId, apiKey: "key-test", operationBudgetMs: 5000 });
  });
  afterEach(async () => {
    await s3.stop();
  });

  it("reads the code and end time from the execution's object", async () => {
    s3.put(`${PREFIX}/srv-a/exe-1`, "3 1765243293\n");
    const store = new ObjectExitStatusStore(objects, TOOLS);
    await expect(store.read("srv-a", "exe-1")).resolves.toEqual({ exitCode: 3, exitedAt: 1765243293_000 });
    expect(s3.requestsFor("GET", `/${s3.diskId}/${PREFIX}/srv-a/exe-1`)).toHaveLength(1);
  });

  it("takes the end time from the object's last-modified time when the file holds the code alone", async () => {
    s3.put(`${PREFIX}/srv-a/exe-1`, "0\n");
    const store = new ObjectExitStatusStore(objects, TOOLS);
    await expect(store.read("srv-a", "exe-1")).resolves.toEqual({ exitCode: 0, exitedAt: FAKE_LAST_MODIFIED });
  });

  it("finds no evidence in a missing, malformed or oversized file", async () => {
    s3.put(`${PREFIX}/srv-a/garbage`, "exited\n");
    s3.put(`${PREFIX}/srv-a/truncated`, "0 17");
    s3.put(`${PREFIX}/srv-a/large`, `0 ${"1".repeat(EXIT_STATUS_MAX_BYTES)}\n`);
    const store = new ObjectExitStatusStore(objects, TOOLS);
    for (const id of ["missing", "garbage", "truncated", "large"])
      await expect(store.read("srv-a", id), id).resolves.toBeNull();
  });

  it("keeps instances apart", async () => {
    s3.put(`${PREFIX}/srv-b/exe-1`, "9 1\n");
    const store = new ObjectExitStatusStore(objects, TOOLS);
    await expect(store.read("srv-a", "exe-1")).resolves.toBeNull();
    await expect(store.read("srv-b", "exe-1")).resolves.toEqual({ exitCode: 9, exitedAt: 1000 });
  });

  it("removes one execution's file and tolerates one already gone", async () => {
    s3.put(`${PREFIX}/srv-a/exe-1`, "0 1\n");
    s3.put(`${PREFIX}/srv-a/exe-2`, "0 1\n");
    const store = new ObjectExitStatusStore(objects, TOOLS);
    // Whether the disk held the file is reported, for the diagnostic log.
    await expect(store.remove("srv-a", "exe-1")).resolves.toBe(true);
    await expect(store.remove("srv-a", "exe-1")).resolves.toBe(false);
    expect(s3.objects.has(`${PREFIX}/srv-a/exe-1`)).toBe(false);
    expect(s3.objects.has(`${PREFIX}/srv-a/exe-2`)).toBe(true);
  });

  it("deletes the file even when a HEAD briefly misses it, reporting what the HEAD saw", async () => {
    s3.put(`${PREFIX}/srv-a/exe-1`, "0 1\n");
    // A file the guest wrote through the mount may not be visible to a HEAD yet.
    s3.intercept = (_request, response, recorded) => {
      if (recorded.method !== "HEAD") return false;
      response.statusCode = 404;
      response.end();
      return true;
    };
    const store = new ObjectExitStatusStore(objects, TOOLS);
    await expect(store.remove("srv-a", "exe-1")).resolves.toBe(false);
    expect(s3.objects.has(`${PREFIX}/srv-a/exe-1`)).toBe(false);
  });

  it("sweeps files of every instance, including abandoned temporaries, once they are old enough", async () => {
    s3.put(`${PREFIX}/srv-a/exe-1`, "0 1\n");
    s3.put(`${PREFIX}/srv-b/exe-2`, "1\n");
    s3.put(`${PREFIX}/srv-b/.exe-3.tmp`, "");
    s3.put(".tools/npm/bin/keep", "tool");
    const hourLater = FAKE_LAST_MODIFIED + 3_600_000;
    const young = new ObjectExitStatusStore(objects, TOOLS, { now: () => hourLater });
    await expect(young.sweep(2 * 3_600_000)).resolves.toBe(0);
    expect(s3.objects.has(`${PREFIX}/srv-a/exe-1`)).toBe(true);

    await expect(young.sweep(30 * 60_000)).resolves.toBe(3);
    expect([...s3.objects.keys()].filter((key) => !key.endsWith("/"))).toEqual([".tools/npm/bin/keep"]);
  });

  it("sweeps nothing when no file was ever written", async () => {
    const store = new ObjectExitStatusStore(objects, TOOLS);
    await expect(store.sweep(0)).resolves.toBe(0);
  });
});

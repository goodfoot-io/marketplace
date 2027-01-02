/**
 * Live gate for delete_files: that a tree with links, odd names and nested
 * directories is really gone as a later command sees it, that a link's target
 * and siblings survive, and that the three cases Archil's answer alone would
 * misreport or only partly refuse (a name no listing shows, a path through a
 * link, another execution's checkout) are reported as they are.
 *
 * @summary Live suite for delete_files against the real object API and mount
 */

import type { Disk } from "disk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { archilClient, createDisk, LiveServer, loadCredentials, teardown } from "./harness.js";
import { responseText, type ToolResponse } from "./plain-text.js";

let disk: Disk;
let server: LiveServer;

beforeAll(async () => {
  const credentials = loadCredentials();
  disk = await createDisk(archilClient(credentials), "delete");
  server = await LiveServer.start(credentials, disk.id);
});

afterAll(async () => {
  await server?.close();
  await teardown(disk);
});

async function remove(args: Record<string, unknown>): Promise<string> {
  const response = (await server.client.callTool(
    { name: "delete_files", arguments: args },
    { timeout: 120_000 },
  )) as ToolResponse;
  return responseText(response);
}

async function run(command: string, extra: Record<string, unknown> = {}): Promise<string> {
  const { last, output } = await server.complete(await server.call("exec_command", { command, ...extra }));
  if (last.exitCode !== 0) throw new Error(`command failed (${String(last.exitCode)}): ${command}\n${output}`);
  return output;
}

describe("delete_files", () => {
  it("deletes a tree of 3,000 files with links and odd names, and nothing beside it", async () => {
    await run(
      [
        "mkdir -p /tmp/t && cd /tmp/t",
        "for d in $(seq 1 30); do mkdir -p a/d$d/e; for f in $(seq 1 100); do echo $f > a/d$d/f$f; done; done",
        "mkdir -p /mnt/archil/one && cp -r a /mnt/archil/one/tree",
        "cd /mnt/archil/one && mkdir target tree2 && echo keep > target/keep && echo keep > tree2/keep",
        "ln -s ../target tree/link && ln -s nowhere tree/dangling && mkfifo tree/fifo",
        `printf x > "$(printf 'tree/cr\\rx')" && printf x > "$(printf 'tree/nl\\nx')" && printf x > 'tree/a&b<c> é'`,
      ].join(" && "),
      { checkoutPaths: [] },
    );
    const dry = await remove({ paths: ["one/tree"], recursive: true, dryRun: true });
    expect(dry).toMatch(/^Dry run, nothing deleted: 3006 files and links and 61 directories would be deleted\n/u);
    const text = await remove({ paths: ["one/tree", "one/missing"], recursive: true });
    expect(text).toMatch(/^Deleted 3006 files and links and 61 directories; confirmed by listing\n/u);
    expect(text).toContain("Did not exist: /mnt/archil/one/missing");
    expect(await run("cd /mnt/archil/one && find . | sort")).toContain(
      [".", "./target", "./target/keep", "./tree2", "./tree2/keep"].join("\n"),
    );
    expect(await run("ls /mnt/archil/one")).not.toMatch(/^tree$/mu);
  });

  it("reports a directory that holds a file no listing shows as still there", async () => {
    await run(
      `mkdir -p /mnt/archil/hid/in && cd /mnt/archil/hid && echo 1 > in/ok && printf x > "$(printf 'in/b\\377')"`,
    );
    const text = await remove({ paths: ["hid"], recursive: true });
    expect(text).toMatch(/^Incomplete: deleted 1 file or link/u);
    expect(text).toContain("/mnt/archil/hid/in");
    expect(text).toContain("not UTF-8");
  });

  it("refuses a path through a link and leaves its target alone", async () => {
    await run("mkdir -p /mnt/archil/ln/real && cd /mnt/archil/ln && echo 1 > real/f && ln -s real link");
    expect(await remove({ paths: ["ln/link/f"] })).toMatch(/^Error SYMLINK_NOT_FOLLOWED/u);
    expect(await remove({ paths: ["ln/link"] })).toMatch(/^Deleted 1 file or link/u);
    expect(await run("cat /mnt/archil/ln/real/f")).toContain("1");
  });

  it("deletes around a running execution's checkout and names it", async () => {
    await run(
      "mkdir -p /mnt/archil/co/held /mnt/archil/co/free && cd /mnt/archil/co && echo 1 > held/f && echo 1 > free/f",
    );
    const holder = await server.call("exec_command", {
      command: "echo ready; sleep 20; cat /mnt/archil/co/held/f",
      checkoutPaths: ["/mnt/archil/co/held"],
      label: "holder",
      waitSeconds: 5,
    });
    const partial = await remove({ paths: ["co"], recursive: true });
    expect(partial).toMatch(/^Incomplete: deleted 1 file or link/u);
    expect(partial).toContain("Failed DELEGATION_CONFLICT on 2 paths");
    expect(partial).toContain(String(holder.executionId));
    expect(await remove({ paths: ["co/held"], recursive: true })).toMatch(
      /^Error DELEGATION_CONFLICT: .*Nothing was deleted/u,
    );
    const { last } = await server.complete(holder);
    expect(last.exitCode).toBe(0);
    expect(await remove({ paths: ["co"], recursive: true })).toMatch(/^Deleted 1 file or link/u);
  });
});

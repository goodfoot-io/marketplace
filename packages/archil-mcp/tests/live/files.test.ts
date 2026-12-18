/**
 * Live gate for native reads: a tail read of a log that a running command is
 * still appending to and paging back through a log past the counted size,
 * grep over a tree with build output, empty, large and linked entries, and
 * every file tool against a real `.agents/skills -> ../.claude/skills` link.
 * Assertions are made on the plain text the model receives.
 *
 * @summary Live suite for read_file tail pages, grep and symbolic-link reporting
 */

import type { Archil, Disk } from "disk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  archilClient,
  type Credentials,
  createDisk,
  LiveServer,
  loadCredentials,
  type Result,
  sleep,
  teardown,
} from "./harness.js";
import { responseText, type ToolResponse } from "./plain-text.js";

let credentials: Credentials;
let archil: Archil;
let disk: Disk;
let server: LiveServer;
const owners: string[] = [];

beforeAll(async () => {
  credentials = loadCredentials();
  archil = archilClient(credentials);
  disk = await createDisk(archil, "files");
  server = await LiveServer.start(credentials, disk.id);
  owners.push(server.ownerId);
});

afterAll(async () => {
  await server?.close();
  await teardown(archil, owners, disk);
});

/**
 * Call a tool and return the model-visible text.
 *
 * @param name - Tool to call
 * @param args - Tool arguments
 * @returns The plain text and whether the call was an error
 */
async function call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const response = (await server.client.callTool({ name, arguments: args }, { timeout: 120_000 })) as ToolResponse;
  return { text: responseText(response), isError: response.isError === true };
}

async function run(command: string): Promise<void> {
  const result = await server.complete(await server.call("exec_command", { command }), 600_000);
  if (result.last.exitCode !== 0) throw new Error(`command failed (${String(result.last.exitCode)}): ${command}`);
}

/**
 * The content of a read_file page: everything after its `Content:` line.
 *
 * @param text - Rendered read_file page
 * @returns The page's file text
 */
function contentOf(text: string): string {
  const marker = "\nContent:\n";
  return text.slice(text.indexOf(marker) + marker.length);
}

describe("read_file tail pages", () => {
  it("follows a log that a running command is still appending to", async () => {
    const start: Result = await server.call("exec_command", {
      command: 'mkdir -p logs && for i in $(seq 1 300); do echo "line $i"; sleep 0.1; done > logs/run.log',
      waitSeconds: 0,
      label: "append log",
    });
    const sizes: number[] = [];
    for (let attempt = 0; attempt < 30 && sizes.length < 3; attempt++) {
      await sleep(2000);
      const page = await call("read_file", { path: "logs/run.log", from: "end", limit: 2 });
      if (page.isError) continue;
      expect(page.text).toMatch(/^Path: \/mnt\/archil\/logs\/run\.log\nEnd of file: lines \d+-\d+ of \d+\n/u);
      expect(contentOf(page.text)).toMatch(/^line \d+\nline \d+\n$/u);
      const size = Number(/\nRead at: size (\d+) bytes, ETag \S+/u.exec(page.text)?.[1]);
      if (sizes.length === 0 || size > (sizes.at(-1) ?? 0)) sizes.push(size);
    }
    // The command is still running while the reads see the file grow.
    expect(sizes.length).toBeGreaterThanOrEqual(3);
    await server.complete(start, 600_000);
    const final = await call("read_file", { path: "logs/run.log", from: "end", limit: 3 });
    expect(final.text).toContain("\nEnd of file: lines 298-300 of 300\n");
    expect(final.text).toContain("\nEarlier lines: offset 295 limit 3\n");
    expect(contentOf(final.text)).toBe("line 298\nline 299\nline 300\n");
  });

  it("pages back by byte position through a log past the counted size", async () => {
    await run("mkdir -p logs && seq 1 200000 | sed 's/^/row /' > logs/big.log");
    const first = await call("read_file", { path: "logs/big.log", from: "end", limit: 2 });
    expect(first.isError).toBe(false);
    expect(first.text).toMatch(/\nEnd of file: bytes \d+-\d+ of \d+ \(line numbers are not counted past 1 MiB\)\n/u);
    expect(contentOf(first.text)).toBe("row 199999\nrow 200000\n");
    const before = Number(/\nEarlier lines: from "end" with beforeByte (\d+)\n/u.exec(first.text)?.[1]);
    expect(before).toBeGreaterThan(1_048_576);
    const second = await call("read_file", { path: "logs/big.log", from: "end", limit: 2, beforeByte: before });
    expect(second.text).toContain(`\nBefore byte ${before}: `);
    expect(contentOf(second.text)).toBe("row 199997\nrow 199998\n");
    const forward = await call("read_file", { path: "logs/big.log", offset: 199_999, limit: 1 });
    expect(contentOf(forward.text)).toBe("row 199999\n");
  });
});

describe("grep", () => {
  beforeAll(async () => {
    await run(
      [
        "mkdir -p tree/src tree/dist tree/node_modules/x tree/real",
        "printf 'needle one\\nhay\\nneedle two\\n' > tree/src/a.ts",
        "printf 'needle in dist\\n' > tree/dist/b.js",
        "printf 'needle in a dependency\\n' > tree/node_modules/x/i.js",
        "printf 'needle behind a link\\n' > tree/real/c.txt",
        ": > tree/src/empty.ts",
        "seq 1 300000 > tree/src/big.log && echo 'needle at the end' >> tree/src/big.log",
        "head -c 1100000 /dev/zero | tr '\\0' 'n' > tree/src/wide.js",
        "printf 'needle\\0binary' > tree/src/blob.bin",
        "ln -s real tree/link",
      ].join(" && "),
    );
  });

  it("finds matches without compute, in logs over 1 MiB too, skipping build output, and says what it skipped", async () => {
    const result = await call("grep", { pattern: "needle", directory: "tree" });
    expect(result.isError).toBe(false);
    expect(result.text.split("\n")).toEqual([
      'Search: "needle" (literal) in /mnt/archil/tree',
      expect.stringMatching(
        /^Scanned: 4 files, \d+ bytes read; skipped 1 binary, 2 empty files, symlinks or special files$/u,
      ),
      "Excluded 2 directories: /mnt/archil/tree/dist, /mnt/archil/tree/node_modules",
      'Not searched in full: 1 file; search it with grep -n in exec_command, or read the end with read_file from "end"',
      "- /mnt/archil/tree/src/wide.js: a line over 1 MiB was not searched; the lines around it were",
      "Search finished, except for the file not searched in full",
      "/mnt/archil/tree/real/c.txt:1:needle behind a link",
      "/mnt/archil/tree/src/a.ts:1:needle one",
      "/mnt/archil/tree/src/a.ts:3:needle two",
      // A log over 1 MiB is searched in ranges, its lines numbered across them.
      "/mnt/archil/tree/src/big.log:300001:needle at the end",
    ]);
  });

  it("searches a log appended to between pages up to the size it first saw, and restarts one rewritten longer", async () => {
    const write = "{ echo 'FAIL early'; seq 1 2000000 | sed 's/^/row /'; echo 'FAIL late'; } > live/job.log";
    await run(`mkdir -p live && ${write}`);
    /**
     * Follow a limit-1 search from a token to its end.
     *
     * @param token - The first page's token
     * @returns Every later page's text, joined
     */
    const rest = async (token: string | undefined): Promise<string> => {
      const texts: string[] = [];
      while (token !== undefined) {
        const page = await call("grep", { pattern: "FAIL", directory: "live", limit: 1, continuationToken: token });
        expect(page.isError).toBe(false);
        texts.push(page.text);
        token = /\nContinue with continuationToken (\S+)$/u.exec(page.text)?.[1];
      }
      return texts.join("\n");
    };
    const firstPage = async (): Promise<string | undefined> => {
      const page = await call("grep", { pattern: "FAIL", directory: "live", limit: 1 });
      expect(page.text).toContain("\n/mnt/archil/live/job.log:1:FAIL early");
      return /\nContinue with continuationToken (\S+)$/u.exec(page.text)?.[1];
    };

    // An append between pages: the search ends at the size it first saw and says the file grew.
    const appendedToken = await firstPage();
    await run("echo 'FAIL appended' >> live/job.log");
    const appended = await rest(appendedToken);
    expect(appended).toContain("\n/mnt/archil/live/job.log:2000002:FAIL late");
    expect(appended).toMatch(/\n- \/mnt\/archil\/live\/job\.log: grew from \d+ to \d+ bytes during the search;/u);
    expect(appended).not.toContain("FAIL appended");
    expect(appended).not.toContain("Search complete");
    expect(appended).not.toContain("Restarted:");

    // A longer rewrite between pages, as a rerun of the command makes: searched again from line 1, never "grew".
    await run(write);
    const rewrittenToken = await firstPage();
    await run("{ echo 'FAIL early'; seq 1 2100000 | sed 's/^/again /'; echo 'FAIL rewritten'; } > live/job.log");
    const rewritten = await rest(rewrittenToken);
    expect(rewritten).toContain("\nRestarted: /mnt/archil/live/job.log changed during the search");
    expect(rewritten).toContain("\n/mnt/archil/live/job.log:2100002:FAIL rewritten");
    expect(rewritten).not.toContain("FAIL late");
    expect(rewritten).not.toContain("grew from");
  });

  it("searches build output with exclude [], matches a regular expression and pages with a token", async () => {
    const everything = await call("grep", { pattern: "needle in", directory: "tree", exclude: [] });
    expect(everything.text).toContain("\n/mnt/archil/tree/dist/b.js:1:needle in dist");
    expect(everything.text).toContain("\n/mnt/archil/tree/node_modules/x/i.js:1:needle in a dependency");
    const regex = await call("grep", { pattern: "^needle (one|two)$", regex: true, directory: "tree/src" });
    expect(regex.text).toContain("\n/mnt/archil/tree/src/a.ts:1:needle one\n/mnt/archil/tree/src/a.ts:3:needle two");
    const first = await call("grep", { pattern: "needle", directory: "tree", limit: 1 });
    expect(first.text).toContain("\nStopped: the match limit was reached\n");
    const token = /\nContinue with continuationToken (\S+)$/u.exec(first.text)?.[1];
    expect(token).toBeDefined();
    const second = await call("grep", { pattern: "needle", directory: "tree", limit: 1, continuationToken: token });
    expect(second.text).toContain("\n/mnt/archil/tree/src/a.ts:1:needle one\n");
  });
});

describe("symbolic links", () => {
  beforeAll(async () => {
    await run(
      [
        "mkdir -p proj/.claude/skills/demo proj/.agents",
        "printf 'skill body\\n' > proj/.claude/skills/demo/SKILL.md",
        "ln -s ../.claude/skills proj/.agents/skills",
      ].join(" && "),
    );
  });

  it("names the link on a path through it, from every tool that takes such a path", async () => {
    for (const [name, args] of [
      ["read_file", { path: "proj/.agents/skills/demo/SKILL.md" }],
      ["read_file", { path: "proj/.agents/skills/demo/SKILL.md", from: "end" }],
      ["stat_file", { path: "proj/.agents/skills/demo/SKILL.md" }],
      ["list_files", { path: "proj/.agents/skills" }],
      ["list_files", { path: "proj/.agents/skills/demo", recursive: true }],
      ["glob", { pattern: "**/*.md", directory: "proj/.agents/skills" }],
      ["grep", { pattern: "skill", directory: "proj/.agents/skills" }],
    ] as const) {
      const result = await call(name, args);
      expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(result.text, `${name} ${JSON.stringify(args)}`).toMatch(
        /^Error SYMLINK_NOT_FOLLOWED: \/mnt\/archil\/proj\/\.agents\/skills is a symbolic link/u,
      );
      expect(result.text).toContain("readlink");
    }
    const target = await call("read_file", { path: "proj/.claude/skills/demo/SKILL.md" });
    expect(contentOf(target.text)).toBe("skill body\n");
  });

  it("reports the link itself as a symlink or special file instead of an empty file", async () => {
    const read = await call("read_file", { path: "proj/.agents/skills" });
    expect(read.text).toMatch(/^Error UNSUPPORTED_FILE_TYPE: .*a symbolic link or special file/u);
    const stat = await call("stat_file", { path: "proj/.agents/skills" });
    expect(stat.isError).toBe(false);
    expect(stat.text).toMatch(
      /^Symlink or special file \/mnt\/archil\/proj\/\.agents\/skills: the object API cannot read it or where it points; run readlink in exec_command\./u,
    );
    const listing = await call("list_files", { path: "proj/.agents" });
    expect(listing.text).toMatch(
      /\n- \/mnt\/archil\/proj\/\.agents\/skills — symlink or special file(, modified \S+)?$/mu,
    );
    const recursive = await call("list_files", { path: "proj", recursive: true });
    expect(recursive.text).toMatch(/\n- \/mnt\/archil\/proj\/\.agents\/skills — symlink or special file/u);
    expect(recursive.text).toMatch(/\n- \/mnt\/archil\/proj\/\.claude\/skills\/demo\/SKILL\.md — file, 11 bytes/u);
    const globbed = await call("glob", { pattern: "**", directory: "proj" });
    expect(globbed.text).toContain("\n/mnt/archil/proj/.agents/skills (symlink or special file)\n");
    const searched = await call("grep", { pattern: "skill body", directory: "proj" });
    expect(searched.text).toContain("; skipped 1 empty files, symlinks or special files\n");
    expect(searched.text).toContain("\n/mnt/archil/proj/.claude/skills/demo/SKILL.md:1:skill body");
  });
});

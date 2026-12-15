/**
 * Drives `archil-mcp init` through a scripted terminal (a PassThrough stdin
 * marked as a TTY) against a fake account, and checks the files it writes,
 * the questions it asks, its exit codes and that the API key is never echoed.
 *
 * @summary Unit tests of the init setup wizard with scripted terminal input and a fake Archil account
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { ProviderError } from "../src/adapters/types.js";
import { type ArchilConnection, INIT_USAGE } from "../src/config.js";
import {
  type DiskSummary,
  defaultDiskName,
  type GitIgnoreStatus,
  type InitAccount,
  type InitDependencies,
  runInitCommand,
  SCHEMA_URL,
  updatedConfig,
  updatedEnvText,
} from "../src/init.js";
import { StartupError } from "../src/startup.js";

const KEY = "key-init-test-secret-0123456789";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/**
 * A named directory inside a fresh temporary parent, so the default disk name is predictable.
 *
 * @param name - Directory name
 * @returns Absolute path of the new directory
 */
function scratch(name = "project"): string {
  const parent = mkdtempSync(join(tmpdir(), "archil-mcp-init-"));
  directories.push(parent);
  const directory = join(parent, name);
  mkdirSync(directory);
  return directory;
}

interface FakeAccount extends InitAccount {
  created: string[];
  keys: string[];
}

function fakeDeps(
  options: { disks?: DiskSummary[]; rejectKeys?: string[]; gitignore?: GitIgnoreStatus; verifyError?: Error } = {},
): { deps: InitDependencies; account: FakeAccount; verified: ArchilConnection[] } {
  const disks = [...(options.disks ?? [{ id: "dsk-existing", name: "existing", status: "ready" }])];
  const verified: ArchilConnection[] = [];
  const account: FakeAccount = {
    created: [],
    keys: [],
    async listDisks() {
      return disks;
    },
    async getDisk(id) {
      return disks.find((disk) => disk.id === id) ?? null;
    },
    async createDisk(name) {
      account.created.push(name);
      const disk = { id: `dsk-new${account.created.length}`, name, status: "ready" };
      disks.push(disk);
      return disk;
    },
  };
  const deps: InitDependencies = {
    account(apiKey) {
      account.keys.push(apiKey);
      if (options.rejectKeys?.includes(apiKey))
        return {
          ...account,
          listDisks: () => Promise.reject(new ProviderError("rejected", "unauthorized", 401)),
        };
      return account;
    },
    async verify(connection) {
      verified.push(connection);
      if (options.verifyError !== undefined) throw options.verifyError;
    },
    gitIgnoreStatus: () => options.gitignore ?? "no repository",
  };
  return { deps, account, verified };
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(
  cwd: string,
  input: string,
  deps: InitDependencies,
  options: { argv?: string[]; tty?: boolean; env?: Record<string, string> } = {},
): Promise<Run> {
  const tty = options.tty ?? true;
  const stdin = Object.assign(new PassThrough(), { isTTY: tty, setRawMode: () => stdin });
  let stdout = "";
  let stderr = "";
  const out = Object.assign(
    new Writable({
      write(chunk: Buffer, _encoding, callback) {
        stdout += chunk.toString("utf8");
        callback();
      },
    }),
    { isTTY: tty, columns: 200 },
  );
  const err = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      stderr += chunk.toString("utf8");
      callback();
    },
  });
  stdin.write(input);
  const code = await runInitCommand(
    options.argv ?? [],
    { stdin, stdout: out, stderr: err, env: { HOME: cwd, ...options.env }, cwd },
    deps,
  );
  return { code, stdout, stderr };
}

/**
 * Terminal input: the key, the default region, then each answer, every one ended with Enter.
 *
 * @param lines - Answers after the region
 * @returns Text to write to the scripted stdin
 */
function answers(...lines: string[]): string {
  return [KEY, "", ...lines].map((line) => `${line}\r`).join("");
}

describe("archil-mcp init arguments", () => {
  it("prints help and exits 0", async () => {
    const result = await run(scratch(), "", fakeDeps().deps, { argv: ["--help"] });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`${INIT_USAGE}\n`);
  });

  it("refuses any other argument with exit 2", async () => {
    for (const argv of [["--disk-id=dsk-1"], ["--yes"], ["extra"], ["--help", "x"]]) {
      const result = await run(scratch(), "", fakeDeps().deps, { argv });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("init takes no options");
    }
  });

  it("refuses to run without a terminal", async () => {
    const result = await run(scratch(), answers("dsk-existing", "y"), fakeDeps().deps, { tty: false });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("init is interactive; run it in a terminal");
  });
});

describe("archil-mcp init module", () => {
  it("loads the disk SDK and the startup module only when the wizard uses them", () => {
    // `init --help` and usage errors import this module; a static import here would load the SDK for them.
    const source = readFileSync(new URL("../src/init.ts", import.meta.url), "utf8");
    const staticImports = [...source.matchAll(/^import (?!type )[^;]*? from "([^"]+)";/gmsu)].map((match) => match[1]);
    expect(staticImports).not.toContain("disk");
    expect(staticImports).not.toContain("./adapters/archil.js");
    expect(staticImports).not.toContain("./startup.js");
  });
});

describe("archil-mcp init wizard", () => {
  it("writes both files for an existing disk, checks them and never echoes the key", async () => {
    const cwd = scratch();
    const { deps, verified, account } = fakeDeps();
    const result = await run(cwd, answers("dsk-existing", "", "y"), deps);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(account.keys).toEqual([KEY]);
    expect(account.created).toEqual([]);
    expect(result.stdout).toContain("dsk-existing  existing  (ready)");
    expect(result.stdout).not.toContain(KEY);
    const envPath = join(cwd, ".env.archil");
    expect(readFileSync(envPath, "utf8")).toBe(`ARCHIL_API_KEY=${KEY}\n`);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(cwd, "archil-mcp.json"), "utf8"))).toEqual({
      $schema: SCHEMA_URL,
      region: "aws-us-east-1",
      diskId: "dsk-existing",
    });
    expect(verified).toHaveLength(1);
    expect(verified[0]).toMatchObject({ apiKey: KEY, diskId: "dsk-existing", region: "aws-us-east-1" });
    expect(verified[0]?.apiKeyFile).toBe(envPath);
    expect(result.stdout).toContain("claude mcp add archil -- npx -y @goodfoot/archil-mcp");
    expect(result.stdout).toContain("archil-mcp shell");
  });

  it("uses the chosen region", async () => {
    const cwd = scratch();
    const { deps, verified } = fakeDeps();
    const result = await run(cwd, [KEY, "2", "dsk-existing", "", "y"].map((line) => `${line}\r`).join(""), deps);
    expect(result.code).toBe(0);
    expect(verified[0]?.region).toBe("aws-us-west-2");
  });

  it("creates a disk on blank input after confirmation, offering archil-mcp-<dirname>", async () => {
    const cwd = scratch("My Project");
    const { deps, account, verified } = fakeDeps();
    const result = await run(cwd, answers("", "", "y", "", "y"), deps);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Name for the new disk [archil-mcp-my-project]");
    expect(account.created).toEqual(["archil-mcp-my-project"]);
    expect(verified[0]?.diskId).toBe("dsk-new1");
  });

  it("returns to the disk prompt when creation is declined", async () => {
    const cwd = scratch();
    const { deps, account, verified } = fakeDeps();
    const result = await run(cwd, answers("", "scratch-disk", "n", "dsk-existing", "", "y"), deps);
    expect(result.code).toBe(0);
    expect(account.created).toEqual([]);
    expect(result.stdout.match(/Disk ID \(leave blank to create a new disk\)/gu)).toHaveLength(2);
    expect(verified[0]?.diskId).toBe("dsk-existing");
  });

  it("re-prompts for an unknown disk ID", async () => {
    const cwd = scratch();
    const { deps, verified } = fakeDeps();
    const result = await run(cwd, answers("dsk-missing", "dsk-existing", "", "y"), deps);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("No disk dsk-missing was found in aws-us-east-1.");
    expect(verified[0]?.diskId).toBe("dsk-existing");
  });

  it("asks for the key again when the control service rejects it", async () => {
    const cwd = scratch();
    const { deps, account } = fakeDeps({ rejectKeys: ["key-bad"] });
    const input = ["key-bad", "", KEY, "", "dsk-existing", "", "y"].map((line) => `${line}\r`).join("");
    const result = await run(cwd, input, deps);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("rejected the API key in aws-us-east-1");
    expect(account.keys).toEqual(["key-bad", KEY]);
    expect(readFileSync(join(cwd, ".env.archil"), "utf8")).toBe(`ARCHIL_API_KEY=${KEY}\n`);
  });

  it("offers the environment's key on an empty answer", async () => {
    const cwd = scratch();
    const { deps, account } = fakeDeps();
    const result = await run(cwd, ["", "", "dsk-existing", "", "y"].map((line) => `${line}\r`).join(""), deps, {
      env: { ARCHIL_API_KEY: KEY },
    });
    expect(result.code).toBe(0);
    expect(account.keys).toEqual([KEY]);
    expect(result.stdout).toContain("Enter uses ARCHIL_API_KEY from the environment");
  });

  it("keeps the stored key and the configured disk when both prompts are answered with Enter", async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, ".env.archil"), `ARCHIL_API_KEY=${KEY}\n`, { mode: 0o600 });
    writeFileSync(
      join(cwd, "archil-mcp.json"),
      JSON.stringify({ $schema: SCHEMA_URL, region: "aws-us-east-1", diskId: "dsk-existing" }),
    );
    const { deps, account, verified } = fakeDeps();
    const result = await run(cwd, "\r\r\r\r", deps);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Enter keeps the key in .env.archil");
    expect(result.stdout).toContain('Disk ID (Enter keeps dsk-existing; type "new" to create a disk)');
    expect(result.stdout).toContain("already hold these settings");
    expect(result.stdout).not.toContain(KEY);
    expect(account.keys).toEqual([KEY]);
    expect(account.created).toEqual([]);
    expect(verified).toHaveLength(1);
  });

  it("leaves a file with optional settings byte for byte unchanged when every prompt is answered with Enter", async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, ".env.archil"), `ARCHIL_API_KEY=${KEY}\n`, { mode: 0o600 });
    const text = `${JSON.stringify(
      {
        $schema: SCHEMA_URL,
        region: "aws-us-east-1",
        diskId: "dsk-existing",
        fileUid: 1000,
        fileGid: 1000,
        commandUser: "file-owner",
        env: { NODE_ENV: "production" },
      },
      null,
      2,
    )}\n`;
    writeFileSync(join(cwd, "archil-mcp.json"), text);
    const { deps, verified } = fakeDeps();
    const result = await run(cwd, "\r\r\r\r", deps);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("File owner: 1000:1000");
    expect(result.stdout).toContain("Commands run as: the file owner, 1000:1000");
    expect(result.stdout).toContain("Variables for every command: NODE_ENV");
    expect(result.stdout).toContain("Change the optional settings? [y/N]");
    expect(result.stdout).toContain("already hold these settings");
    expect(readFileSync(join(cwd, "archil-mcp.json"), "utf8")).toBe(text);
    expect(verified).toHaveLength(1);
  });

  it("sets the file owner, the command user and variables, refusing what config loading refuses", async () => {
    const cwd = scratch();
    const { deps, verified } = fakeDeps();
    const input = answers(
      "dsk-existing",
      "y",
      "1000",
      "70000:1",
      "1000:1001",
      "y",
      "NODE_ENV",
      "ARCHIL_X=1",
      "PATH=/bin",
      "TOKEN=key-abc",
      "1BAD=x",
      "NODE_ENV=production",
      "GREETING=$HOME stays as written",
      "-MISSING",
      "",
      "y",
    );
    const result = await run(cwd, input, deps);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Enter two IDs from 0 to 65535 as uid:gid");
    expect(result.stdout).toContain("Write NAME=value, such as NODE_ENV=production.");
    expect(result.stdout).toContain("ARCHIL_X is refused");
    expect(result.stdout).toContain("set PATH with the path setting instead");
    expect(result.stdout).toContain("must not hold credentials");
    expect(result.stdout).toContain('"1BAD" is not a valid variable name');
    expect(result.stdout).toContain("MISSING is not set.");
    expect(result.stdout).toContain(
      "with region aws-us-east-1 and diskId dsk-existing, fileUid 1000, fileGid 1001, commandUser file-owner, env NODE_ENV, GREETING",
    );
    expect(JSON.parse(readFileSync(join(cwd, "archil-mcp.json"), "utf8"))).toEqual({
      $schema: SCHEMA_URL,
      region: "aws-us-east-1",
      diskId: "dsk-existing",
      fileUid: 1000,
      fileGid: 1001,
      commandUser: "file-owner",
      env: { NODE_ENV: "production", GREETING: "$HOME stays as written" },
    });
    expect(verified[0]?.fileOwner).toEqual({ uid: 1000, gid: 1001 });
  });

  it('clears the file owner and the command user with "root", and edits variables in an existing file', async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, ".env.archil"), `ARCHIL_API_KEY=${KEY}\n`, { mode: 0o600 });
    writeFileSync(
      join(cwd, "archil-mcp.json"),
      JSON.stringify({
        region: "aws-us-east-1",
        diskId: "dsk-existing",
        fileUid: 1000,
        fileGid: 1000,
        commandUser: "file-owner",
        env: { KEEP: "1", DROP: "2", CHANGE: "3" },
      }),
    );
    const { deps } = fakeDeps();
    const input = ["", "", "", "y", "root", "-DROP", "CHANGE=4", "ADD=5", "", "y"].map((line) => `${line}\r`).join("");
    const result = await run(cwd, input, deps);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      "add $schema, remove fileUid, remove fileGid, remove commandUser, change env.CHANGE, set env.ADD, remove env.DROP",
    );
    expect(JSON.parse(readFileSync(join(cwd, "archil-mcp.json"), "utf8"))).toEqual({
      region: "aws-us-east-1",
      diskId: "dsk-existing",
      env: { KEEP: "1", CHANGE: "4", ADD: "5" },
      $schema: SCHEMA_URL,
    });
  });

  it('creates a disk only on "new" when a disk is configured, and drops a configured disk that no longer exists', async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, "archil-mcp.json"), JSON.stringify({ diskId: "dsk-existing" }));
    const created = fakeDeps();
    const first = await run(cwd, answers("new", "", "y", "", "y"), created.deps);
    expect(first.code).toBe(0);
    expect(created.account.created).toEqual(["archil-mcp-project"]);

    const gone = scratch();
    writeFileSync(join(gone, "archil-mcp.json"), JSON.stringify({ diskId: "dsk-gone" }));
    const missing = fakeDeps();
    const second = await run(gone, answers("", "dsk-existing", "", "y"), missing.deps);
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("No disk dsk-gone was found");
    expect(second.stdout).toContain("Disk ID (leave blank to create a new disk)");
    expect(missing.account.created).toEqual([]);
  });

  it("adds .env.archil to .gitignore when git does not ignore it", async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, ".gitignore"), "node_modules");
    const { deps } = fakeDeps({ gitignore: "not ignored" });
    const result = await run(cwd, answers("dsk-existing", "", "", "y"), deps);
    expect(result.code).toBe(0);
    expect(readFileSync(join(cwd, ".gitignore"), "utf8")).toBe("node_modules\n/.env.archil\n");
  });

  it("updates existing files in place, shows the changes and keeps other settings", async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, ".env.archil"), "# mine\nARCHIL_API_KEY=key-old\nARCHIL_MCP_VCPU_COUNT=4\n", {
      mode: 0o600,
    });
    writeFileSync(join(cwd, "archil-mcp.json"), JSON.stringify({ diskId: "dsk-old", vcpuCount: 4 }));
    const { deps } = fakeDeps();
    const result = await run(cwd, answers("dsk-existing", "", "y"), deps);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("replace ARCHIL_API_KEY");
    expect(result.stdout).toContain("diskId dsk-old -> dsk-existing");
    expect(result.stdout).toContain("Write these changes? [y/N]");
    expect(readFileSync(join(cwd, ".env.archil"), "utf8")).toBe(
      `# mine\nARCHIL_API_KEY=${KEY}\nARCHIL_MCP_VCPU_COUNT=4\n`,
    );
    expect(JSON.parse(readFileSync(join(cwd, "archil-mcp.json"), "utf8"))).toEqual({
      diskId: "dsk-existing",
      vcpuCount: 4,
      $schema: SCHEMA_URL,
      region: "aws-us-east-1",
    });
  });

  it("writes nothing when overwriting is declined by default", async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, "archil-mcp.json"), '{"diskId":"dsk-old"}');
    const { deps, verified } = fakeDeps();
    const result = await run(cwd, answers("dsk-existing", "", ""), deps);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("Nothing was written.");
    expect(readFileSync(join(cwd, "archil-mcp.json"), "utf8")).toBe('{"diskId":"dsk-old"}');
    expect(verified).toEqual([]);
  });

  it("stops before asking anything when an existing file is invalid", async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, ".env.archil"), "NOT_ARCHIL=1\n", { mode: 0o600 });
    const { deps, account } = fakeDeps();
    const result = await run(cwd, answers("dsk-existing", "y"), deps);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("sets unknown variable NOT_ARCHIL");
    expect(account.keys).toEqual([]);
  });

  it("warns when the environment overrides what init wrote", async () => {
    const cwd = scratch();
    const { deps, verified } = fakeDeps();
    const result = await run(cwd, answers("dsk-existing", "", "y"), deps, { env: { ARCHIL_DISK_ID: "dsk-env" } });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("warning: the disk is dsk-env, not dsk-existing");
    expect(verified[0]?.diskId).toBe("dsk-env");
  });

  it("warns when the environment overrides the file owner init wrote", async () => {
    const cwd = scratch();
    const { deps } = fakeDeps();
    const result = await run(cwd, answers("dsk-existing", "y", "1000:1001", "", "", "y"), deps, {
      env: { ARCHIL_MCP_FILE_UID: "5", ARCHIL_MCP_FILE_GID: "6" },
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("warning: the file owner is 5:6, not 1000:1001");
  });

  it("warns when the environment overrides the command account init wrote", async () => {
    const cwd = scratch();
    const { deps } = fakeDeps();
    const result = await run(cwd, answers("dsk-existing", "y", "1000:1001", "y", "", "y"), deps, {
      env: { ARCHIL_MCP_COMMAND_USER: "root" },
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("warning: commands run as root, not the file owner");
  });

  it("drops spaces around a variable's name and value", async () => {
    const cwd = scratch();
    const { deps } = fakeDeps();
    const result = await run(cwd, answers("dsk-existing", "y", "", " GREETING =  hello there  ", "", "y"), deps);
    expect(result.code).toBe(0);
    expect(JSON.parse(readFileSync(join(cwd, "archil-mcp.json"), "utf8")).env).toEqual({ GREETING: "hello there" });
  });

  it("exits 1 with the check's message when the startup check fails", async () => {
    const cwd = scratch();
    const { deps } = fakeDeps({ verifyError: new StartupError("the object service denied access") });
    const result = await run(cwd, answers("dsk-existing", "", "y"), deps);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("the files were written, but the check failed: the object service denied access");
  });

  it("exits 130 on Ctrl-C", async () => {
    const cwd = scratch();
    const { deps } = fakeDeps();
    const result = await run(cwd, `${KEY}\r\x03`, deps);
    expect(result.code).toBe(130);
    expect(result.stderr).toContain("interrupted");
  });

  it("exits 1 when input ends", async () => {
    const cwd = scratch();
    const { deps } = fakeDeps();
    const stdinEnd = `${KEY}\r\x04`;
    const result = await run(cwd, stdinEnd, deps);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("input ended");
  });
});

describe("init file helpers", () => {
  it("replaces, appends and quotes the key line", () => {
    expect(updatedEnvText(null, "abc")).toBe("ARCHIL_API_KEY=abc\n");
    expect(updatedEnvText("A=1", "abc")).toBe("A=1\nARCHIL_API_KEY=abc\n");
    expect(updatedEnvText("export ARCHIL_API_KEY='abc'\n", "abc")).toBe("export ARCHIL_API_KEY='abc'\n");
    expect(updatedEnvText("ARCHIL_API_KEY=old\n", "a#b")).toBe("ARCHIL_API_KEY='a#b'\n");
    expect(updatedEnvText("", "a'b\"c")).toBe('ARCHIL_API_KEY="a\'b\\"c"\n');
  });

  it("orders a new config file and reports changes to an existing one", () => {
    expect(updatedConfig(null, "aws-us-east-1", "dsk-1")).toEqual({
      text: `${JSON.stringify({ $schema: SCHEMA_URL, region: "aws-us-east-1", diskId: "dsk-1" }, null, 2)}\n`,
      changes: [],
    });
    expect(
      updatedConfig({ $schema: "x", region: "aws-us-east-1", diskId: "dsk-1" }, "aws-us-east-1", "dsk-1").changes,
    ).toEqual([]);
    expect(updatedConfig({ region: "aws-us-west-2" }, "aws-us-east-1", "dsk-1").changes).toEqual([
      "add $schema",
      "region aws-us-west-2 -> aws-us-east-1",
      "set diskId dsk-1",
    ]);
  });

  it("writes optional settings after diskId in a new file and only reports real changes", () => {
    const optional = { fileOwner: { uid: 1, gid: 2 }, commandUser: "file-owner", env: { A: "x" } } as const;
    expect(JSON.parse(updatedConfig(null, "aws-us-east-1", "dsk-1", optional).text)).toEqual({
      $schema: SCHEMA_URL,
      region: "aws-us-east-1",
      diskId: "dsk-1",
      fileUid: 1,
      fileGid: 2,
      commandUser: "file-owner",
      env: { A: "x" },
    });
    const current = { $schema: "x", region: "aws-us-east-1", diskId: "dsk-1", fileUid: 1, fileGid: 2, env: { A: "x" } };
    expect(
      updatedConfig(current, "aws-us-east-1", "dsk-1", { fileOwner: { uid: 1, gid: 2 }, env: { A: "x" } }).changes,
    ).toEqual([]);
    expect(updatedConfig(current, "aws-us-east-1", "dsk-1", { env: {} }).changes).toEqual(["remove env.A"]);
  });

  it("derives the default disk name from the directory", () => {
    expect(defaultDiskName("/home/me/My Project!")).toBe("archil-mcp-my-project");
    expect(defaultDiskName("/")).toBe("archil-mcp");
  });
});

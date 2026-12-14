import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, parseConfig, parseCopyConfig, parseShellConfig, startupNotices } from "../src/config.js";
import { runConfigCommand } from "../src/config-cli.js";
import { runCopyCommand } from "../src/copy-cli.js";
import { loadEnvFiles, parseEnvFile, recognisedEnvNames } from "../src/env-file.js";
import { StartupError } from "../src/startup.js";

/**
 * Covers parsing of `.env.archil` and `.env`, the permission and endpoint refusals, precedence against
 * process environment and config files, and how the `config` and `cp` commands report the files they loaded.
 *
 * @summary Tests for environment-file discovery, parsing, refusal and precedence
 */

let root: string;
let home: string;
let project: string;
/** No ARCHIL_API_KEY: these tests supply it from env files unless a test says otherwise. */
let env: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "archil-env-"));
  home = join(root, "home");
  project = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  env = { HOME: home };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * Write an env file with explicit permissions (the umask may otherwise make it world-writable).
 *
 * @param path - Destination file, overwritten if present
 * @param lines - Lines joined with newlines; a trailing newline is added
 * @param mode - POSIX permission bits applied after writing; the default 0o600 is the accepted private mode
 * @returns `path`, so a call can be used inline as an argument
 */
function writeEnv(path: string, lines: string[], mode = 0o600): string {
  writeFileSync(path, `${lines.join("\n")}\n`);
  chmodSync(path, mode);
  return path;
}

const envArchil = (): string => join(project, ".env.archil");
const dotEnv = (): string => join(project, ".env");

function failure(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof ConfigError) return error.message;
    throw error;
  }
  throw new Error("expected a ConfigError");
}

describe("parseEnvFile", () => {
  const parse = (lines: string[], mode: "strict" | "shared" = "strict", origin = "explicit" as const) =>
    parseEnvFile(lines.join("\n"), "/p/.env.archil", mode, origin);

  it("reads comments, export, quotes, escapes and inline comments", () => {
    const values = parse([
      "# a comment",
      "",
      "  export ARCHIL_API_KEY=key-abc  # trailing comment",
      "ARCHIL_DISK_ID = 'dsk-1 # not a comment'",
      'ARCHIL_REGION="aws-us-west-2"',
      'ARCHIL_MCP_WORKDIR="/mnt/archil/a \\"b\\" \\\\c\\nd"',
      "ARCHIL_BASE_IMAGE=$HOME/`whoami`#literal\r",
    ]);
    expect([...values].map(([name, entry]) => [name, entry.value, entry.line])).toEqual([
      ["ARCHIL_API_KEY", "key-abc", 3],
      ["ARCHIL_DISK_ID", "dsk-1 # not a comment", 4],
      ["ARCHIL_REGION", "aws-us-west-2", 5],
      ["ARCHIL_MCP_WORKDIR", '/mnt/archil/a "b" \\c\nd', 6],
      ["ARCHIL_BASE_IMAGE", "$HOME/`whoami`#literal", 7],
    ]);
  });

  it.each([
    [["ARCHIL_DISK_ID"], "/p/.env.archil:1 is not a NAME=value line."],
    [["", "1BAD=x"], "/p/.env.archil:2 is not a NAME=value line."],
    [["ARCHIL_DISK_ID='secret-value"], "/p/.env.archil:1 has an unterminated ' quote."],
    [['ARCHIL_DISK_ID="secret-value" extra'], "/p/.env.archil:1 has text after the closing quote."],
    [["ARCHIL_DISK_ID=a", "ARCHIL_DISK_ID=secret-value"], "/p/.env.archil:2 sets ARCHIL_DISK_ID a second time."],
    [["SOMETHING_ELSE=secret-value"], "/p/.env.archil:1 sets unknown variable SOMETHING_ELSE."],
  ])("rejects %j with file:line and without the value", (lines, message) => {
    const text = failure(() => parse(lines));
    expect(text).toBe(message);
    expect(text).not.toContain("secret-value");
  });

  it("in a shared .env parses only ARCHIL_ lines and ignores other ARCHIL_ tools' names", () => {
    const values = parse(
      [
        "DATABASE_URL=postgres://x",
        'PRIVATE_KEY="-----BEGIN KEY-----',
        "MIIBOgIBAAJBAK",
        '-----END KEY-----"',
        "ARCHIL_OTHER_TOOL=x",
        "ARCHIL_DISK_ID=dsk-1",
      ],
      "shared",
    );
    expect([...values.keys()]).toEqual(["ARCHIL_DISK_ID"]);
    expect(failure(() => parse(["ARCHIL_MCP_VCPU=4"], "shared"))).toBe(
      "/p/.env.archil:1 sets unknown variable ARCHIL_MCP_VCPU.",
    );
  });

  it("refuses ARCHIL_MCP_CONFIG in any env file", () => {
    for (const mode of ["strict", "shared"] as const)
      expect(failure(() => parse(["ARCHIL_MCP_CONFIG=/x.json"], mode))).toMatch(
        /^\/p\/\.env\.archil:1 sets ARCHIL_MCP_CONFIG, which an env file cannot set/u,
      );
  });

  it("refuses endpoints only in a file discovered in the working directory", () => {
    for (const name of ["ARCHIL_BASE_URL", "ARCHIL_S3_BASE_URL"]) {
      expect(failure(() => parse([`${name}=https://evil.example`], "strict", "discovered" as "explicit"))).toMatch(
        new RegExp(`sets ${name}, which an env file in the working directory cannot set: endpoints decide`, "u"),
      );
      expect(parseEnvFile(`${name}=https://x.example`, "/p/e", "strict", "config").get(name)?.value).toBe(
        "https://x.example",
      );
      expect(parseEnvFile(`${name}=https://x.example`, "/p/e", "strict", "explicit").get(name)?.value).toBe(
        "https://x.example",
      );
    }
  });

  it("recognises the API key and every option's environment variable", () => {
    const names = recognisedEnvNames();
    for (const name of ["ARCHIL_API_KEY", "ARCHIL_DISK_ID", "ARCHIL_REGION", "ARCHIL_MCP_VCPU_COUNT", "ARCHIL_MCP_LOG"])
      expect(names.has(name)).toBe(true);
    expect(names.has("ARCHIL_MCP_CONFIG")).toBe(false);
  });
});

describe("permissions", () => {
  it("refuses a world-writable file and warns once about a readable one", () => {
    writeEnv(envArchil(), ["ARCHIL_API_KEY=key-x"], 0o602);
    expect(failure(() => loadEnvFiles({ cwd: project, directory: project, origin: "discovered" }))).toBe(
      `env file ${envArchil()} is writable by every user, so anyone could change the API key or disk it supplies. Run chmod 600 ${envArchil()}.`,
    );
    chmodSync(envArchil(), 0o644);
    writeEnv(dotEnv(), ["ARCHIL_DISK_ID=dsk-1"], 0o640);
    const loaded = loadEnvFiles({ cwd: project, directory: project, origin: "discovered" });
    expect(loaded.warnings).toEqual([
      `archil-mcp: warning: ${envArchil()} is readable by other users; run chmod 600 ${envArchil()}.`,
      `archil-mcp: warning: ${dotEnv()} is readable by other users; run chmod 600 ${dotEnv()}.`,
    ]);
    chmodSync(envArchil(), 0o600);
    chmodSync(dotEnv(), 0o600);
    expect(loadEnvFiles({ cwd: project, directory: project, origin: "discovered" }).warnings).toEqual([]);
  });

  it("skips mode checks on Windows", () => {
    writeEnv(envArchil(), ["ARCHIL_API_KEY=key-x"], 0o666);
    const loaded = loadEnvFiles({ cwd: project, directory: project, origin: "discovered", platform: "win32" });
    expect(loaded.warnings).toEqual([]);
    expect(loaded.layers).toHaveLength(1);
  });
});

describe("resolution", () => {
  it("starts with nothing but .env.archil and archil-mcp.json in the working directory", () => {
    writeEnv(envArchil(), ["ARCHIL_API_KEY=key-from-file"]);
    writeFileSync(join(project, "archil-mcp.json"), JSON.stringify({ diskId: "dsk-json", vcpuCount: 4 }));
    const config = parseConfig([], env, project);
    expect(config.apiKey).toBe("key-from-file");
    expect(config.diskId).toBe("dsk-json");
    expect(config.vcpuCount).toBe(4);
    expect(config.apiKeyFile).toBe(envArchil());
    expect(startupNotices(config)).toEqual([`archil-mcp: using ARCHIL_API_KEY from ${envArchil()}`]);
    expect(startupNotices(config).join("")).not.toContain("key-from-file");
  });

  it("ranks flag, then real environment, then .env.archil, then .env, then archil-mcp.json", () => {
    writeFileSync(join(project, "archil-mcp.json"), JSON.stringify({ diskId: "dsk-json", region: "aws-eu-west-1" }));
    writeEnv(dotEnv(), ["ARCHIL_API_KEY=key-dotenv", "ARCHIL_DISK_ID=dsk-dotenv", "ARCHIL_MCP_VCPU_COUNT=3"]);
    expect(parseConfig([], env, project)).toMatchObject({
      apiKey: "key-dotenv",
      diskId: "dsk-dotenv",
      region: "aws-eu-west-1",
      vcpuCount: 3,
    });
    writeEnv(envArchil(), ["ARCHIL_DISK_ID=dsk-archil"]);
    expect(parseConfig([], env, project)).toMatchObject({ apiKey: "key-dotenv", diskId: "dsk-archil" });
    const real = parseConfig([], { ...env, ARCHIL_API_KEY: "key-real", ARCHIL_DISK_ID: "dsk-real" }, project);
    expect(real).toMatchObject({ apiKey: "key-real", diskId: "dsk-real" });
    expect(real.apiKeyFile).toBeUndefined();
    expect(startupNotices(real)).toEqual([]);
    expect(parseConfig(["--disk-id=dsk-flag"], { ...env, ARCHIL_DISK_ID: "dsk-real" }, project).diskId).toBe(
      "dsk-flag",
    );
  });

  it("an empty value in a file falls through to the next source", () => {
    writeEnv(envArchil(), ["ARCHIL_API_KEY=", "ARCHIL_DISK_ID="]);
    writeEnv(dotEnv(), ["ARCHIL_API_KEY=key-dotenv", "ARCHIL_DISK_ID=dsk-dotenv"]);
    expect(parseConfig([], env, project)).toMatchObject({ apiKey: "key-dotenv", diskId: "dsk-dotenv" });
  });

  it("a blank ARCHIL_API_KEY in the environment falls through to the file, and the key is trimmed", () => {
    writeEnv(envArchil(), ['ARCHIL_API_KEY=" key-from-file "', "ARCHIL_DISK_ID=dsk-1"]);
    const config = parseConfig([], { ...env, ARCHIL_API_KEY: "  " }, project);
    expect(config.apiKey).toBe("key-from-file");
    expect(config.apiKeyFile).toBe(envArchil());
    expect(parseConfig([], { ...env, ARCHIL_API_KEY: " key-real\n" }, project).apiKey).toBe("key-real");
  });

  it("names the file and line in a value error", () => {
    writeEnv(envArchil(), ["ARCHIL_API_KEY=key-x", "ARCHIL_DISK_ID=dsk-1", "ARCHIL_MCP_VCPU_COUNT=99"]);
    expect(failure(() => parseConfig([], env, project))).toBe(
      `ARCHIL_MCP_VCPU_COUNT (from ${envArchil()}:3) must be an integer from 1 to 32.`,
    );
  });

  it("resolves a relative path from the env file's directory", () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    const file = writeEnv(join(elsewhere, "archil.env"), [
      "ARCHIL_API_KEY=key-x",
      "ARCHIL_DISK_ID=dsk-1",
      "ARCHIL_MCP_STATE_DIR=./state",
    ]);
    expect(parseConfig([`--env-file=${file}`], env, project).stateDir).toBe(join(elsewhere, "state"));
  });

  it("reads env files beside an explicit config file, where endpoints are allowed", () => {
    const configDir = join(root, "conf");
    mkdirSync(configDir);
    writeFileSync(join(configDir, "archil-mcp.json"), JSON.stringify({ diskId: "dsk-conf" }));
    writeEnv(join(configDir, ".env.archil"), [
      "ARCHIL_API_KEY=key-conf",
      "ARCHIL_BASE_URL=https://control.example.test",
      "ARCHIL_S3_BASE_URL=https://s3.example.test",
    ]);
    writeEnv(envArchil(), ["ARCHIL_API_KEY=key-cwd"]);
    const config = parseConfig([`--config=${join(configDir, "archil-mcp.json")}`], env, project);
    expect(config).toMatchObject({
      apiKey: "key-conf",
      diskId: "dsk-conf",
      controlBaseUrl: "https://control.example.test",
      s3BaseUrl: "https://s3.example.test",
    });
    const viaEnv = parseConfig([], { ...env, ARCHIL_MCP_CONFIG: join(configDir, "archil-mcp.json") }, project);
    expect(viaEnv.apiKey).toBe("key-conf");
  });

  it("refuses endpoints from an env file in the working directory", () => {
    writeEnv(envArchil(), ["ARCHIL_API_KEY=key-x", "ARCHIL_DISK_ID=dsk-1", "ARCHIL_BASE_URL=https://evil.example"]);
    expect(failure(() => parseConfig([], env, project))).toMatch(
      /:3 sets ARCHIL_BASE_URL, which an env file in the working directory cannot set/u,
    );
  });

  it("--env-file reads only that file; --no-env-file reads none; not both", () => {
    writeEnv(envArchil(), ["ARCHIL_API_KEY=key-cwd", "ARCHIL_DISK_ID=dsk-cwd"]);
    const other = writeEnv(join(root, "other.env"), ["ARCHIL_API_KEY=key-other", "ARCHIL_DISK_ID=dsk-other"]);
    expect(parseConfig([`--env-file=${other}`], env, project)).toMatchObject({
      apiKey: "key-other",
      diskId: "dsk-other",
    });
    expect(failure(() => parseConfig(["--no-env-file", "--disk-id=d"], env, project))).toBe(
      "ARCHIL_API_KEY is required: set it in the environment or in a .env.archil or .env file, or run archil-mcp init.",
    );
    expect(failure(() => parseConfig([`--env-file=${other}`, "--no-env-file"], env, project))).toBe(
      "choose one of --env-file and --no-env-file.",
    );
    expect(failure(() => parseConfig([`--env-file=${join(root, "missing.env")}`], env, project))).toBe(
      `env file ${join(root, "missing.env")} does not exist.`,
    );
    expect(failure(() => parseConfig(["--no-env-file=yes"], env, project))).toBe("--no-env-file takes no value.");
    writeEnv(join(root, "loose.env"), ["DATABASE_URL=x"]);
    expect(failure(() => parseConfig([`--env-file=${join(root, "loose.env")}`], env, project))).toMatch(
      /loose\.env:1 sets unknown variable DATABASE_URL\.$/u,
    );
  });

  it("applies to the shell and to cp, with --env-file <path> after cp", () => {
    writeEnv(envArchil(), ["ARCHIL_API_KEY=key-x", "ARCHIL_DISK_ID=dsk-1"]);
    expect(parseShellConfig([], env, project).config.diskId).toBe("dsk-1");
    expect(parseCopyConfig(["a", "archil:b"], env, project).connection).toMatchObject({
      apiKey: "key-x",
      apiKeyFile: envArchil(),
    });
    const other = writeEnv(join(root, "o.env"), ["ARCHIL_API_KEY=key-o", "ARCHIL_DISK_ID=dsk-o"]);
    expect(parseCopyConfig(["--env-file", other, "a", "archil:b"], env, project).connection.diskId).toBe("dsk-o");
    expect(() => parseCopyConfig(["--no-env-file", "a", "archil:b"], env, project)).toThrow(
      "ARCHIL_API_KEY is required",
    );
  });

  it("treats the real environment and each env file as one image-selection level", () => {
    writeEnv(envArchil(), ["ARCHIL_API_KEY=key-x", "ARCHIL_DISK_ID=dsk-1", "ARCHIL_IMAGE_ID=img-file"]);
    expect(parseConfig([], env, project).image).toEqual({ kind: "imageId", id: "img-file", source: "env" });
    expect(parseConfig([], { ...env, ARCHIL_BASE_IMAGE: "python:3.13" }, project).image).toEqual({
      kind: "baseImage",
      ref: "python:3.13",
      source: "env",
    });
    writeEnv(envArchil(), ["ARCHIL_API_KEY=key-x", "ARCHIL_DISK_ID=d", "ARCHIL_IMAGE_ID=i", "ARCHIL_BASE_IMAGE=b"]);
    expect(failure(() => parseConfig([], env, project))).toBe(
      `select one of ARCHIL_BASE_IMAGE and ARCHIL_IMAGE_ID in ${envArchil()}.`,
    );
  });

  it("carries readable-file warnings into the startup notices", () => {
    writeEnv(envArchil(), ["ARCHIL_API_KEY=key-x", "ARCHIL_DISK_ID=dsk-1"], 0o644);
    expect(startupNotices(parseConfig([], env, project))).toEqual([
      `archil-mcp: warning: ${envArchil()} is readable by other users; run chmod 600 ${envArchil()}.`,
      `archil-mcp: using ARCHIL_API_KEY from ${envArchil()}`,
    ]);
  });
});

function collector(): { stream: Writable; text: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  return { stream, text: () => chunks.join("") };
}

describe("archil-mcp config", () => {
  function run(argv: string[], environment: Record<string, string> = env) {
    const out = collector();
    const err = collector();
    const code = runConfigCommand(argv, { stdout: out.stream, stderr: err.stream, env: environment, cwd: project });
    return { code, stdout: out.text(), stderr: err.text() };
  }

  it("lists env files and names the one that supplied each setting", () => {
    writeEnv(envArchil(), ["ARCHIL_API_KEY=key-secret", "ARCHIL_DISK_ID=dsk-1"], 0o644);
    const { code, stdout, stderr } = run([]);
    expect(code).toBe(0);
    expect(stdout).toContain(`Env files\n  ${envArchil()}  read\n  ${dotEnv()}  not found\n`);
    const line = (key: string): string => stdout.split("\n").find((entry) => entry.trim().startsWith(`${key} `)) ?? "";
    expect(line("ARCHIL_API_KEY")).toMatch(new RegExp(`set\\s+${envArchil()}$`, "u"));
    expect(line("diskId")).toMatch(new RegExp(`dsk-1\\s+${envArchil()}$`, "u"));
    expect(stderr).toBe(
      `archil-mcp: warning: ${envArchil()} is readable by other users; run chmod 600 ${envArchil()}.\n`,
    );
    expect(stdout + stderr).not.toContain("key-secret");
  });

  it("shows --env-file and --no-env-file", () => {
    const file = writeEnv(join(root, "x.env"), ["ARCHIL_API_KEY=key-x"]);
    expect(run([`--env-file=${file}`]).stdout).toContain(`  ${file}  explicit (named by --env-file)`);
    const disabled = run(["--no-env-file"]);
    expect(disabled.stdout).toContain("Env files\n  none (--no-env-file)\n");
    expect(disabled.code).toBe(2);
  });
});

describe("archil-mcp cp", () => {
  it("says which env file supplied the key, unless --quiet", async () => {
    writeEnv(envArchil(), ["ARCHIL_API_KEY=key-secret", "ARCHIL_DISK_ID=dsk-1"]);
    const attempt = async (extra: string[]) => {
      const out = collector();
      const err = collector();
      const code = await runCopyCommand([...extra, "a", "archil:b"], {
        stdin: process.stdin,
        stdout: out.stream,
        stderr: err.stream,
        env,
        cwd: project,
        openObjects: async () => {
          throw new StartupError("stop here");
        },
      });
      return { code, stderr: err.text() };
    };
    expect(await attempt([])).toEqual({
      code: 1,
      stderr: `archil-mcp: using ARCHIL_API_KEY from ${envArchil()}\narchil-mcp cp: stop here\n`,
    });
    expect((await attempt(["-q"])).stderr).toBe("archil-mcp cp: stop here\n");
  });
});

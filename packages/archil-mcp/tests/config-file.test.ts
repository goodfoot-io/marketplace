import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_BASE_IMAGE,
  explainConfig,
  parseConfig,
  parseCopyConfig,
  parseShellConfig,
} from "../src/config.js";
import { runConfigCommand } from "../src/config-cli.js";
import {
  CONFIG_FILE_KEYS,
  CONFIG_FILE_NAME,
  configFileLocations,
  loadConfigFiles,
  parseConfigFile,
} from "../src/config-file.js";

/**
 * Exercises `archil-mcp.json` discovery across user and project locations, key validation, merging, the secret
 * and endpoint refusals, `cp` settings and the output of the `config` command.
 *
 * @summary Tests for config-file discovery, validation, merging and the config command
 */

let root: string;
let home: string;
let project: string;
let env: Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "archil-config-"));
  home = join(root, "home");
  project = join(root, "project");
  mkdirSync(join(home, ".config"), { recursive: true });
  mkdirSync(project, { recursive: true });
  env = { ARCHIL_API_KEY: "key-test", HOME: home };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeJson(path: string, value: unknown): string {
  writeFileSync(path, JSON.stringify(value));
  return path;
}

const userFile = (): string => join(home, ".config", CONFIG_FILE_NAME);
const projectFile = (): string => join(project, CONFIG_FILE_NAME);

describe("config file discovery", () => {
  it("finds the project file in cwd and the user file under ~/.config or XDG_CONFIG_HOME", () => {
    expect(configFileLocations(env, project)).toEqual({ project: projectFile(), user: userFile() });
    expect(configFileLocations({ ...env, XDG_CONFIG_HOME: "/xdg" }, project).user).toBe("/xdg/archil-mcp.json");
    expect(configFileLocations({ ...env, XDG_CONFIG_HOME: "relative" }, project).user).toBe(userFile());
  });

  it("skips absent files and reports what was consulted", () => {
    const loaded = loadConfigFiles({ env, cwd: project });
    expect(loaded.layers).toEqual([]);
    expect(loaded.consulted).toEqual([
      { path: projectFile(), origin: "project", found: false },
      { path: userFile(), origin: "user", found: false },
    ]);
  });

  it("does not search parent directories", () => {
    writeJson(join(root, CONFIG_FILE_NAME), { diskId: "dsk-parent" });
    expect(() => parseConfig([], env, project)).toThrow("specify an existing disk");
  });

  it("merges the project file over the user file key by key", () => {
    writeJson(userFile(), { diskId: "dsk-user", region: "aws-us-west-2", vcpuCount: 4 });
    writeJson(projectFile(), { diskId: "dsk-project", memSizeMib: 8192 });
    const config = parseConfig([], env, project);
    expect(config).toMatchObject({ diskId: "dsk-project", region: "aws-us-west-2", vcpuCount: 4, memSizeMib: 8192 });
  });

  it("applies CLI over environment over project over user", () => {
    writeJson(userFile(), { diskId: "dsk-user", vcpuCount: 3, memSizeMib: 512, timeoutSeconds: 30 });
    writeJson(projectFile(), { vcpuCount: 5, memSizeMib: 1024 });
    const config = parseConfig(["--vcpu-count=8"], { ...env, ARCHIL_MCP_MEM_SIZE_MIB: "2048" }, project);
    expect(config).toMatchObject({ diskId: "dsk-user", vcpuCount: 8, memSizeMib: 2048, timeoutSeconds: 30 });
  });

  it("reads only the explicit file from --config or ARCHIL_MCP_CONFIG, the flag winning", () => {
    writeJson(projectFile(), { diskId: "dsk-project" });
    writeJson(userFile(), { region: "aws-eu-west-1" });
    const a = writeJson(join(root, "a.json"), { diskId: "dsk-a" });
    const b = writeJson(join(root, "b.json"), { diskId: "dsk-b" });
    const flagged = parseConfig([`--config=${a}`], { ...env, ARCHIL_MCP_CONFIG: b }, project);
    expect(flagged).toMatchObject({ diskId: "dsk-a", region: "aws-us-east-1" });
    expect(parseConfig([], { ...env, ARCHIL_MCP_CONFIG: b }, project).diskId).toBe("dsk-b");
    expect(parseConfig(["--config=../b.json"], env, project).diskId).toBe("dsk-b");
  });

  it("refuses a missing or invalid explicit file", () => {
    expect(() => parseConfig(["--config=missing.json"], env, project)).toThrow(
      `config file ${join(project, "missing.json")} does not exist.`,
    );
    writeFileSync(join(root, "bad.json"), "{ nope");
    expect(() => parseConfig([`--config=${join(root, "bad.json")}`], env, project)).toThrow(/is not valid JSON/u);
    writeJson(join(root, "array.json"), ["diskId"]);
    expect(() => parseConfig([`--config=${join(root, "array.json")}`], env, project)).toThrow(
      /must contain a JSON object/u,
    );
    expect(() => parseConfig([`--config=${root}`], env, project)).toThrow(/is a directory/u);
  });

  it("refuses an invalid discovered file instead of skipping it", () => {
    writeFileSync(projectFile(), "not json");
    expect(() => parseConfig(["--disk-id=dsk-1"], env, project)).toThrow(ConfigError);
  });
});

describe("config file contents", () => {
  it("resolves relative local paths from the file's directory", () => {
    const directory = join(root, "settings");
    mkdirSync(directory);
    const file = writeJson(join(directory, "c.json"), {
      diskId: "dsk-1",
      stateDir: "state",
      spoolDir: "./spool",
      log: "../diag.jsonl",
    });
    const config = parseConfig([`--config=${file}`], env, project);
    expect(config.stateDir).toBe(join(directory, "state"));
    expect(config.spoolDir).toBe(join(directory, "spool"));
    expect(config.logFile).toBe(join(root, "diag.jsonl"));
    expect(parseConfig([`--config=${file}`, "--state-dir=here"], env, project).stateDir).toBe(join(project, "here"));
  });

  it("uses a file's stateDir verbatim for the shell", () => {
    writeJson(projectFile(), { diskId: "dsk-1", stateDir: "/var/state" });
    expect(parseShellConfig([], env, project).config.stateDir).toBe("/var/state");
  });

  it("validates ranges and formats with the flags' validators, naming the key and file", () => {
    writeJson(projectFile(), { diskId: "dsk-1", vcpuCount: 33 });
    expect(() => parseConfig([], env, project)).toThrow(
      `vcpuCount (from ${projectFile()}) must be an integer from 1 to 32.`,
    );
    writeJson(projectFile(), { diskId: "dsk-1", vcpuCount: 2.5 });
    expect(() => parseConfig([], env, project)).toThrow(`vcpuCount (from ${projectFile()}) must be an integer`);
    writeJson(projectFile(), { diskId: "dsk-1", workdir: "relative" });
    expect(() => parseConfig([], env, project)).toThrow(
      `workdir (from ${projectFile()}) must be an absolute POSIX guest path.`,
    );
    writeJson(projectFile(), { diskId: "bad id" });
    expect(() => parseConfig([], env, project)).toThrow(`diskId (from ${projectFile()}) must be a single identifier`);
    writeJson(projectFile(), { diskId: "dsk-1", region: "mars-1" });
    expect(() => parseConfig([], env, project)).toThrow(`region (from ${projectFile()}) must be one of`);
    writeJson(projectFile(), { diskId: "" });
    expect(() => parseConfig([], env, project)).toThrow(`diskId (from ${projectFile()}) must be a nonempty string.`);
    writeJson(projectFile(), { diskId: 7 });
    expect(() => parseConfig([], env, project)).toThrow(`diskId (from ${projectFile()}) must be a nonempty string.`);
  });

  it("refuses unknown keys and accepts $schema", () => {
    writeJson(projectFile(), { $schema: "https://example.test/schema.json", diskId: "dsk-1" });
    expect(parseConfig([], env, project).diskId).toBe("dsk-1");
    writeJson(projectFile(), { diskId: "dsk-1", vcpus: 2 });
    expect(() => parseConfig([], env, project)).toThrow(`unknown key "vcpus" in ${projectFile()}.`);
    writeJson(projectFile(), { diskId: "dsk-1", cp: { jobs: 2 } });
    expect(() => parseConfig([], env, project)).toThrow(`unknown key "cp.jobs" in ${projectFile()}.`);
  });

  it("refuses credentials: credential-like keys and values that look like an API key", () => {
    const message = `${projectFile()} must not hold credentials; set ARCHIL_API_KEY in the environment or in a .env.archil file.`;
    for (const contents of [
      { apiKey: "abc" },
      { diskId: "dsk-1", token: "abc" },
      { diskId: "dsk-1", cp: { password: "x" } },
      { diskId: "key-abcdef" },
      { diskId: "dsk-1", cp: { exclude: ["key-0123"] } },
      { $schema: "key-0123" },
    ]) {
      writeJson(projectFile(), contents);
      const attempt = (): unknown => parseConfig([], env, project);
      expect(attempt).toThrow(message);
      try {
        attempt();
      } catch (error) {
        expect(String(error)).not.toMatch(/key-0123|key-abcdef/u);
      }
    }
  });

  it("refuses endpoints in a project file but accepts them in the user file and an explicit file", () => {
    const endpoints = { baseUrl: "https://control.example.test", s3BaseUrl: "https://s3.example.test" };
    writeJson(projectFile(), { diskId: "dsk-1", ...endpoints });
    expect(() => parseConfig([], env, project)).toThrow(
      `baseUrl (from ${projectFile()}) is not allowed in a project config file: endpoints decide where your API key is sent`,
    );
    expect(() => parseConfig([], env, project)).toThrow(`Put baseUrl in ${userFile()} or pass --config.`);
    rmSync(projectFile());
    writeJson(userFile(), { diskId: "dsk-1", ...endpoints });
    expect(parseConfig([], env, project)).toMatchObject({
      baseUrlOverride: "https://control.example.test",
      s3BaseUrl: "https://s3.example.test",
    });
    const explicit = writeJson(join(project, "explicit.json"), { diskId: "dsk-1", ...endpoints });
    expect(parseConfig([`--config=${explicit}`], env, project).controlBaseUrl).toBe("https://control.example.test");
  });

  it("layers the image selection: one level decides, both at one level is an error", () => {
    writeJson(userFile(), { diskId: "dsk-1", imageId: "img-user" });
    expect(parseConfig([], env, project).image).toEqual({ kind: "imageId", id: "img-user", source: "file" });
    writeJson(projectFile(), { baseImage: "python:3.13" });
    expect(parseConfig([], env, project).image).toEqual({ kind: "baseImage", ref: "python:3.13", source: "file" });
    expect(parseConfig([], { ...env, ARCHIL_IMAGE_ID: "img-env" }, project).image).toEqual({
      kind: "imageId",
      id: "img-env",
      source: "env",
    });
    expect(parseConfig(["--base-image=alpine"], { ...env, ARCHIL_IMAGE_ID: "img-env" }, project).image).toEqual({
      kind: "baseImage",
      ref: "alpine",
      source: "cli",
    });
    writeJson(projectFile(), { baseImage: "python:3.13", imageId: "img-1" });
    expect(() => parseConfig([], env, project)).toThrow(
      `${projectFile()} sets both baseImage and imageId; select one.`,
    );
    rmSync(projectFile());
    rmSync(userFile());
    expect(parseConfig(["--disk-id=d"], env, project).image).toEqual({
      kind: "baseImage",
      ref: DEFAULT_BASE_IMAGE,
      source: "default",
    });
  });

  it("validates file contents directly", () => {
    expect(parseConfigFile('{"vcpuCount": 4}', "/f.json", "user").values.get("vcpuCount")).toBe(4);
    expect(() => parseConfigFile('{"cp": []}', "/f.json", "user")).toThrow("cp (from /f.json) must be an object.");
    expect(() => parseConfigFile('{"cp": {"exclude": "x"}}', "/f.json", "user")).toThrow(
      "cp.exclude (from /f.json) must be an array of nonempty strings.",
    );
    expect(() => parseConfigFile('{"$schema": 1}', "/f.json", "user")).toThrow(
      "$schema (from /f.json) must be a string.",
    );
  });

  it("describes every flag that has a config key with matching bounds and defaults", () => {
    const keys = CONFIG_FILE_KEYS.map((spec) => spec.key);
    expect(keys).toContain("diskId");
    expect(keys).toContain("cp.parallel");
    expect(keys).not.toContain("apiKey");
    for (const spec of CONFIG_FILE_KEYS.filter((entry) => entry.type === "integer" && entry.default !== undefined)) {
      if (spec.key.startsWith("cp.")) continue;
      const config = parseConfig(["--disk-id=d"], env, project);
      const field = spec.key as "vcpuCount";
      expect(config[field]).toBe(spec.default);
      const { maximum } = spec;
      if (maximum === undefined) {
        const large = parseConfig(["--disk-id=d", `${spec.flag}=${Number.MAX_SAFE_INTEGER}`], env, project);
        expect(large[field]).toBe(Number.MAX_SAFE_INTEGER);
        expect(() => parseConfig(["--disk-id=d", `${spec.flag}=0`], env, project)).toThrow(
          `${spec.flag} must be an integer of at least ${spec.minimum}.`,
        );
        continue;
      }
      expect(() => parseConfig(["--disk-id=d", `${spec.flag}=${maximum + 1}`], env, project)).toThrow(
        `${spec.flag} must be an integer from ${spec.minimum} to ${maximum}.`,
      );
    }
  });
});

describe("path from config files", () => {
  it("takes the array from the highest file that sets it, below the environment and env files", () => {
    writeJson(userFile(), { diskId: "dsk-1", path: ["/user"] });
    writeJson(projectFile(), { path: ["$PATH", "/mnt/archil/bin"] });
    expect(parseConfig([], env, project).path).toEqual(["$PATH", "/mnt/archil/bin"]);
    writeFileSync(join(project, ".env.archil"), "ARCHIL_MCP_PATH=/from/env-file:$PATH\n", { mode: 0o600 });
    expect(parseConfig([], env, project).path).toEqual(["/from/env-file", "$PATH"]);
    expect(parseConfig([], { ...env, ARCHIL_MCP_PATH: "/from/env" }, project).path).toEqual(["/from/env"]);
  });

  it("validates entries from a file and refuses an empty array or a string", () => {
    writeJson(projectFile(), { diskId: "dsk-1", path: ["relative"] });
    expect(() => parseConfig([], env, project)).toThrow(
      `path (from ${projectFile()}) entry "relative" must be an absolute guest path.`,
    );
    writeJson(projectFile(), { diskId: "dsk-1", path: [] });
    expect(() => parseConfig([], env, project)).toThrow(
      `path (from ${projectFile()}) must list at least one directory.`,
    );
    writeJson(projectFile(), { diskId: "dsk-1", path: "$PATH:/mnt/archil/bin" });
    expect(() => parseConfig([], env, project)).toThrow(
      `path (from ${projectFile()}) must be an array of nonempty strings.`,
    );
  });
});

describe("env from config files", () => {
  it("keeps static values exactly as written and leaves commandEnv unset without env", () => {
    // A braced reference, built in pieces so it is plainly not a template placeholder here.
    const braced = ["x y $", "{Z}"].join("");
    writeJson(projectFile(), { diskId: "dsk-1", env: { A: "$HOME", B: "", C: braced } });
    expect(parseConfig([], { ...env, HOME: home, Z: "z" }, project).commandEnv).toEqual({
      A: "$HOME",
      B: "",
      C: braced,
    });
    writeJson(projectFile(), { diskId: "dsk-1" });
    expect(parseConfig([], env, project)).not.toHaveProperty("commandEnv");
  });

  it("merges the project file over the user file variable by variable", () => {
    writeJson(userFile(), { diskId: "dsk-1", env: { SHARED: "user", USER_ONLY: "u" } });
    writeJson(projectFile(), { env: { SHARED: "project", PROJECT_ONLY: "p" } });
    expect(parseConfig([], env, project).commandEnv).toEqual({
      SHARED: "project",
      USER_ONLY: "u",
      PROJECT_ONLY: "p",
    });
  });

  it.each([
    ["a non-object", { env: ["A=1"] }, "env (from FILE) must be an object of variable names and string values."],
    ["an invalid name", { env: { "1A": "x" } }, 'env (from FILE): "1A" is not a valid variable name.'],
    ["an ARCHIL_ name", { env: { ARCHIL_DISK_ID: "x" } }, "env (from FILE): ARCHIL_DISK_ID is refused"],
    ["a reserved internal name", { env: { ARCHIL_MCP_INTERNAL_X: "x" } }, "ARCHIL_MCP_INTERNAL_X is refused"],
    ["PATH", { env: { PATH: "/bin" } }, "env (from FILE): set PATH with the path setting instead."],
    ["a non-string value", { env: { A: 1 } }, "env (from FILE): the value of A must be a string."],
    ["a NUL in a value", { env: { A: "x\0y" } }, "env (from FILE): the value of A contains NUL."],
  ])("refuses %s, naming the key and file", (_name, contents, message) => {
    writeJson(projectFile(), { diskId: "dsk-1", ...contents });
    expect(() => parseConfig([], env, project)).toThrow(message.replace("FILE", projectFile()));
  });

  it("refuses a value that looks like an API key", () => {
    writeJson(projectFile(), { diskId: "dsk-1", env: { TOKEN: "key-abc" } });
    expect(() => parseConfig([], env, project)).toThrow(`${projectFile()} must not hold credentials`);
  });

  it("limits the merged map to one command's 128 entries and 65,536 bytes", () => {
    const many = (prefix: string, count: number): Record<string, string> =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`${prefix}${index}`, "x"]));
    writeJson(userFile(), { diskId: "dsk-1", env: many("U", 64) });
    writeJson(projectFile(), { env: many("P", 64) });
    expect(Object.keys(parseConfig([], env, project).commandEnv ?? {})).toHaveLength(128);
    writeJson(projectFile(), { env: many("P", 65) });
    expect(() => parseConfig([], env, project)).toThrow("env sets 129 variables; the limit is 128.");
    writeJson(projectFile(), { env: { BIG: "x".repeat(65_534) } });
    // 246 bytes from the user file's 64 variables, plus BIG and its value.
    expect(() => parseConfig([], env, project)).toThrow(
      `env holds ${246 + 3 + 65_534} UTF-8 bytes of names and values; the limit is 65536.`,
    );
  });
});

describe("instructions from config files", () => {
  it("keeps the text without surrounding whitespace and leaves instructions unset without it", () => {
    writeJson(projectFile(), { diskId: "dsk-1", instructions: "  Run tests with $TEST_CMD.\nThen lint.\n" });
    expect(parseConfig([], env, project).instructions).toBe("Run tests with $TEST_CMD.\nThen lint.");
    writeJson(projectFile(), { diskId: "dsk-1" });
    expect(parseConfig([], env, project)).not.toHaveProperty("instructions");
  });

  it("takes the project file's text in place of the user file's", () => {
    writeJson(userFile(), { diskId: "dsk-1", instructions: "From the user file." });
    expect(parseConfig([], env, project).instructions).toBe("From the user file.");
    writeJson(projectFile(), { instructions: "From the project file." });
    expect(parseConfig([], env, project).instructions).toBe("From the project file.");
  });

  it("sets no length limit", () => {
    writeJson(projectFile(), { diskId: "dsk-1", instructions: "x".repeat(100_000) });
    expect(parseConfig([], env, project).instructions).toHaveLength(100_000);
  });

  it.each([
    ["an empty string", "", "instructions (from FILE) must be a nonempty string."],
    ["a non-string", ["a"], "instructions (from FILE) must be a nonempty string."],
    ["blank text", " \n\t", "instructions (from FILE) must not be blank."],
    ["a NUL", "a\0b", "instructions (from FILE) contains NUL."],
  ])("refuses %s, naming the key and file", (_name, instructions, message) => {
    writeJson(projectFile(), { diskId: "dsk-1", instructions });
    expect(() => parseConfig([], env, project)).toThrow(message.replace("FILE", projectFile()));
  });

  it("is not checked for text that looks like an API key, unlike other values", () => {
    writeJson(projectFile(), { diskId: "dsk-1", instructions: "key-value stores are preferred." });
    expect(parseConfig([], env, project).instructions).toBe("key-value stores are preferred.");
    writeJson(projectFile(), { diskId: "dsk-1", instructions: "Notes.", workdir: "key-abc" });
    expect(() => parseConfig([], env, project)).toThrow(`${projectFile()} must not hold credentials`);
  });

  it("is reported by archil-mcp config with its opening, length and file", () => {
    const text = `${"a".repeat(60)}bcd`;
    writeJson(projectFile(), { diskId: "dsk-1", instructions: text });
    const row = explainConfig([], env, project).rows.find((entry) => entry.key === "instructions");
    expect(row).toEqual({ key: "instructions", value: `"${"a".repeat(60)}…" (63 characters)`, source: projectFile() });
    writeJson(projectFile(), { diskId: "dsk-1" });
    expect(explainConfig([], env, project).rows.find((entry) => entry.key === "instructions")).toEqual({
      key: "instructions",
      value: "not set",
      source: "default",
    });
  });
});

describe("cp settings from config files", () => {
  it("reads connection settings, the parallel default and exclude patterns", () => {
    writeJson(userFile(), { diskId: "dsk-user", cp: { parallel: 16, exclude: ["*.log"] } });
    writeJson(projectFile(), { cp: { exclude: ["node_modules/"] } });
    const parsed = parseCopyConfig(["--exclude=dist", "a", "archil:b"], env, project);
    expect(parsed.connection.diskId).toBe("dsk-user");
    expect(parsed.options.parallel).toBe(16);
    // The project file's list replaces the user file's; command-line patterns come after.
    expect(parsed.options.excludes).toEqual(["node_modules/", "dist"]);
    expect(parseCopyConfig(["-j", "4", "a", "archil:b"], env, project).options.parallel).toBe(4);
  });

  it("accepts --config with a separate value and validates cp.parallel against the flag's bounds", () => {
    const file = writeJson(join(root, "c.json"), { diskId: "dsk-c", cp: { parallel: 65 } });
    expect(() => parseCopyConfig(["--config", file, "a", "archil:b"], env, project)).toThrow(
      `cp.parallel (from ${file}) must be an integer from 1 to 64.`,
    );
    writeJson(file, { diskId: "dsk-c" });
    const parsed = parseCopyConfig(["--config", file, "a", "archil:b"], env, project);
    expect(parsed.connection.diskId).toBe("dsk-c");
    expect(parsed.options.parallel).toBe(8);
  });

  it("is ignored by the server", () => {
    writeJson(projectFile(), { diskId: "dsk-1", cp: { parallel: 2 } });
    expect(parseConfig([], env, project).diskId).toBe("dsk-1");
  });
});

describe("archil-mcp config", () => {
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

  function run(argv: string[], environment: Record<string, string> = env) {
    const out = collector();
    const err = collector();
    const code = runConfigCommand(argv, { stdout: out.stream, stderr: err.stream, env: environment, cwd: project });
    return { code, stdout: out.text(), stderr: err.text() };
  }

  it("prints the files consulted and every setting with its source", () => {
    writeJson(userFile(), { region: "aws-us-west-2" });
    writeJson(projectFile(), { diskId: "dsk-1", cp: { exclude: ["*.log"] } });
    const { code, stdout, stderr } = run(["--vcpu-count=4"], { ...env, ARCHIL_MCP_MEM_SIZE_MIB: "1024" });
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain(`${projectFile()}  project, read`);
    expect(stdout).toContain(`${userFile()}  user, read`);
    const line = (key: string): string => stdout.split("\n").find((entry) => entry.trim().startsWith(`${key} `)) ?? "";
    expect(line("ARCHIL_API_KEY")).toMatch(/set\s+environment ARCHIL_API_KEY$/u);
    expect(line("diskId")).toMatch(new RegExp(`dsk-1\\s+${projectFile()}$`, "u"));
    expect(line("region")).toMatch(new RegExp(`aws-us-west-2\\s+${userFile()}$`, "u"));
    expect(line("vcpuCount")).toMatch(/4\s+--vcpu-count$/u);
    expect(line("memSizeMib")).toMatch(/1024\s+environment ARCHIL_MCP_MEM_SIZE_MIB$/u);
    expect(line("timeoutSeconds")).toMatch(/120\s+default$/u);
    expect(line("baseUrl")).toMatch(/default \(regional\)$/u);
    expect(line("imageId")).toMatch(/not set\s+-$/u);
    expect(line("cp.exclude")).toMatch(new RegExp(`\\*\\.log\\s+${projectFile()}$`, "u"));
    expect(line("path")).toMatch(/default \(\$PATH\)\s+default$/u);
    expect(stdout).not.toContain("key-test");
  });

  it("lists each env variable with its value and the file it came from", () => {
    writeJson(userFile(), { env: { SHARED: "user", USER_ONLY: "u" } });
    writeJson(projectFile(), { diskId: "dsk-1", env: { SHARED: "project value" } });
    const { code, stdout } = run([]);
    expect(code).toBe(0);
    const line = (key: string): string => stdout.split("\n").find((entry) => entry.trim().startsWith(`${key} `)) ?? "";
    expect(line("env")).toMatch(new RegExp(`SHARED, USER_ONLY\\s+${projectFile()}$`, "u"));
    expect(line("env.SHARED")).toMatch(new RegExp(`"project value"\\s+${projectFile()}$`, "u"));
    expect(line("env.USER_ONLY")).toMatch(new RegExp(`"u"\\s+${userFile()}$`, "u"));
    writeJson(userFile(), {});
    writeJson(projectFile(), { diskId: "dsk-1" });
    expect(
      run([])
        .stdout.split("\n")
        .find((entry) => entry.trim().startsWith("env ")),
    ).toMatch(/none\s+default$/u);
  });

  it("shows an explicit file and reports missing required settings with exit 2", () => {
    const file = writeJson(join(root, "c.json"), { region: "aws-eu-west-1" });
    const { code, stdout, stderr } = run([`--config=${file}`], { HOME: home });
    expect(code).toBe(2);
    expect(stdout).toContain(`${file}  explicit (named by --config)`);
    expect(stdout).toMatch(/ARCHIL_API_KEY\s+not set \(required\)/u);
    expect(stdout).toMatch(/diskId\s+not set \(required\)/u);
    expect(stderr).toBe("archil-mcp config: missing required settings: ARCHIL_API_KEY, diskId.\n");
  });

  it("exits 2 with the error for an invalid config", () => {
    writeJson(projectFile(), { diskId: "dsk-1", vcpuCount: 0 });
    const { code, stdout, stderr } = run([]);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain(`vcpuCount (from ${projectFile()}) must be an integer from 1 to 32.`);
  });

  it("prints help", () => {
    const { code, stdout } = run(["--help"]);
    expect(code).toBe(0);
    expect(stdout).toContain("archil-mcp config [options]");
  });

  it("explains without contacting anything or requiring the key", () => {
    const explanation = explainConfig(["--disk-id=dsk-1"], { HOME: home }, project);
    expect(explanation.missing).toEqual(["ARCHIL_API_KEY"]);
    expect(explanation.rows.find((row) => row.key === "stateDir")?.value).toMatch(/archil-mcp\/dsk-1$/u);
  });
});

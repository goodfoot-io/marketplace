/**
 * Covers option, environment and config-file resolution for the server,
 * `shell` and `cp` commands, and the usage text.
 *
 * @summary Unit tests for startup configuration parsing
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONFIG_USAGE,
  COPY_USAGE,
  ConfigError,
  DEFAULT_BASE_IMAGE,
  type Environment,
  HelpRequested,
  INIT_USAGE,
  parseConfig as parseConfigIn,
  parseCopyConfig as parseCopyConfigIn,
  parseShellConfig as parseShellConfigIn,
  SHELL_USAGE,
  USAGE,
  VersionRequested,
} from "../src/config.js";
import { CONFIG_FILE_KEYS } from "../src/config-file.js";
import { recognisedEnvNames } from "../src/env-file.js";

/**
 * An empty working directory, so no test reads a real archil-mcp.json,
 * .env.archil or .env (the package directory holds live credentials).
 */
const EMPTY_CWD = mkdtempSync(join(tmpdir(), "archil-mcp-config-"));
const parseConfig = (argv: readonly string[], environment: Environment, cwd = EMPTY_CWD) =>
  parseConfigIn(argv, environment, cwd);
const parseShellConfig = (argv: readonly string[], environment: Environment, cwd = EMPTY_CWD) =>
  parseShellConfigIn(argv, environment, cwd);
const parseCopyConfig = (argv: readonly string[], environment: Environment, cwd = EMPTY_CWD) =>
  parseCopyConfigIn(argv, environment, cwd);

const env = { ARCHIL_API_KEY: "key-test", HOME: "/home/test" } as const;

describe("parseConfig", () => {
  it("applies documented defaults", () => {
    const config = parseConfig(["--disk-id=dsk-abc123"], env, "/work");
    expect(config).toMatchObject({
      diskId: "dsk-abc123",
      region: "aws-us-east-1",
      controlBaseUrl: "https://control.green.us-east-1.aws.prod.archil.com",
      s3BaseUrl: "https://s3.green.us-east-1.aws.prod.archil.com",
      image: { kind: "baseImage", ref: DEFAULT_BASE_IMAGE, source: "default" },
      workdir: "/mnt/archil",
      toolsDir: "/mnt/archil/.tools",
      vcpuCount: 2,
      memSizeMib: 4096,
      timeoutSeconds: 120,
      maxConcurrentExecutions: 16,
      maxWaitSeconds: 50,
    });
    expect(config.stateDir).toMatch(/\/\.local\/state\/archil-mcp\/dsk-abc123$/u);
    expect(config.logFile).toBeUndefined();
    expect(config.spoolDir).toBeUndefined();
  });

  it("prefers CLI values over the environment and resolves local paths from cwd", () => {
    const config = parseConfig(
      ["--disk-id=dsk-cli", "--state-dir=./state", "--log=diag.jsonl", "--vcpu-count=4"],
      { ...env, ARCHIL_DISK_ID: "dsk-env", ARCHIL_MCP_VCPU_COUNT: "8", ARCHIL_MCP_MEM_SIZE_MIB: "8192" },
      "/work",
    );
    expect(config.diskId).toBe("dsk-cli");
    expect(config.vcpuCount).toBe(4);
    expect(config.memSizeMib).toBe(8192);
    expect(config.stateDir).toBe("/work/state");
    expect(config.logFile).toBe("/work/diag.jsonl");
  });

  it("uses an absolute XDG_STATE_HOME for the default state directory", () => {
    const config = parseConfig(["--disk-id=dsk-1"], { ...env, XDG_STATE_HOME: "/xdg" });
    expect(config.stateDir).toBe("/xdg/archil-mcp/dsk-1");
    const relative = parseConfig(["--disk-id=dsk-1"], { ...env, XDG_STATE_HOME: "relative" });
    expect(relative.stateDir).not.toContain("relative");
  });

  it("treats an empty ARCHIL_MCP_LOG as disabled", () => {
    expect(parseConfig(["--disk-id=d"], { ...env, ARCHIL_MCP_LOG: "" }).logFile).toBeUndefined();
  });

  it("returns help and version before checking credentials", () => {
    expect(() => parseConfig(["--help"], {})).toThrow(HelpRequested);
    expect(() => parseConfig(["-h", "--bogus"], {})).toThrow(HelpRequested);
    expect(() => parseConfig(["--version"], {})).toThrow(VersionRequested);
  });

  it.each([
    [
      [],
      {},
      "ARCHIL_API_KEY is required: set it in the environment or in a .env.archil or .env file, or run archil-mcp init.",
    ],
    [[], env, "specify an existing disk with --disk-id, ARCHIL_DISK_ID or diskId in an archil-mcp.json file."],
    [["--disk-id=d", "--max-wait-seconds=51"], env, "--max-wait-seconds must be an integer from 0 to 50."],
    [["--disk-id=d", "--vcpu-count=0"], env, "--vcpu-count must be an integer from 1 to 32."],
    [["--disk-id=d", "--timeout-seconds=1.5"], env, "--timeout-seconds must be an integer from 1 to 86400."],
    [["--disk-id=d", "--disk-id=e"], env, "--disk-id was given more than once."],
    [["--disk-id=d", "--unknown=1"], env, "unknown option --unknown."],
    [["--disk-id=d", "extra"], env, 'unexpected argument "extra".'],
    [["--disk-id"], env, "--disk-id requires a value, written as --disk-id=<value>."],
    [["--disk-id=d", "--workdir=relative"], env, "--workdir must be an absolute POSIX guest path."],
    [["--disk-id=d", "--tools-dir=/tmp/tools"], env, "--tools-dir must be a directory inside /mnt/archil."],
    [["--disk-id=d", "--region=mars-1"], env, "--region must be one of"],
    [["--disk-id=../x"], env, "--disk-id must be a single identifier"],
  ])("rejects %j", (argv, environment, message) => {
    expect(() => parseConfig(argv, environment)).toThrow(ConfigError);
    expect(() => parseConfig(argv, environment)).toThrow(message);
  });

  describe("image selection", () => {
    it("rejects two CLI selectors", () => {
      expect(() => parseConfig(["--disk-id=d", "--base-image=a", "--image-id=b"], env)).toThrow(
        "select one of --base-image and --image-id.",
      );
    });

    it("lets one CLI selector discard both environment selectors", () => {
      const config = parseConfig(["--disk-id=d", "--image-id=img-1"], {
        ...env,
        ARCHIL_BASE_IMAGE: "python:3.13",
        ARCHIL_IMAGE_ID: "img-env",
      });
      expect(config.image).toEqual({ kind: "imageId", id: "img-1", source: "cli" });
    });

    it("rejects two environment selectors and accepts one", () => {
      expect(() => parseConfig(["--disk-id=d"], { ...env, ARCHIL_BASE_IMAGE: "a", ARCHIL_IMAGE_ID: "b" })).toThrow(
        "select one of ARCHIL_BASE_IMAGE and ARCHIL_IMAGE_ID.",
      );
      expect(parseConfig(["--disk-id=d"], { ...env, ARCHIL_BASE_IMAGE: "python:3.13" }).image).toEqual({
        kind: "baseImage",
        ref: "python:3.13",
        source: "env",
      });
    });
  });

  describe("endpoints", () => {
    it("requires an object URL with a custom control URL", () => {
      expect(() => parseConfig(["--disk-id=d", "--base-url=https://control.example.test"], env)).toThrow(
        "a custom control endpoint requires --s3-base-url, ARCHIL_S3_BASE_URL or s3BaseUrl.",
      );
      const config = parseConfig(
        ["--disk-id=d", "--base-url=https://control.example.test/", "--s3-base-url=https://s3.example.test"],
        env,
      );
      expect(config.baseUrlOverride).toBe("https://control.example.test");
      expect(config.s3BaseUrl).toBe("https://s3.example.test");
    });

    it("keeps the regional control URL when only the object URL is given", () => {
      const config = parseConfig(
        ["--disk-id=d", "--region=aws-eu-west-1", "--s3-base-url=https://s3.example.test"],
        env,
      );
      expect(config.controlBaseUrl).toBe("https://control.green.eu-west-1.aws.prod.archil.com");
      expect(config.baseUrlOverride).toBeUndefined();
    });

    it.each([[["--region=gcp-us-central1"]], [["--region=gcp-us-central1", "--s3-base-url=https://s3.example.test"]]])(
      "rejects the storage-only public region (%j)",
      (argv) => {
        expect(() => parseConfig(["--disk-id=d", ...argv], env)).toThrow(
          "public gcp-us-central1 supports disk storage only. Select a disk in a public compute region or a compute-enabled BYOC deployment.",
        );
      },
    );

    it("accepts a storage-only region name for a BYOC deployment with custom endpoints", () => {
      const config = parseConfig(
        [
          "--disk-id=d",
          "--region=gcp-us-central1",
          "--base-url=https://control.byoc.example.test",
          "--s3-base-url=https://s3.byoc.example.test",
        ],
        env,
      );
      expect(config.region).toBe("gcp-us-central1");
      expect(config.controlBaseUrl).toBe("https://control.byoc.example.test");
    });

    it("rejects a tools directory in the reserved .archil namespace", () => {
      expect(() => parseConfig(["--disk-id=d", "--tools-dir=/mnt/archil/.archil/tools"], env)).toThrow(
        "--tools-dir must not use the reserved /mnt/archil/.archil namespace.",
      );
    });

    it.each([
      "http://control.example.test",
      "https://user:pass@control.example.test",
      "https://control.example.test/?q=1",
      "not a url",
    ])("rejects unsafe endpoint %s", (url) => {
      expect(() =>
        parseConfig(["--disk-id=d", `--base-url=${url}`, "--s3-base-url=https://s3.example.test"], env),
      ).toThrow(ConfigError);
    });
  });
});

/** The braced form of $PATH, which the path setting does not expand. */
const BRACED_PATH = "$" + "{PATH}";

describe("path setting", () => {
  it("is unset by default, so the default PATH applies", () => {
    expect(parseConfig(["--disk-id=d"], env).path).toBeUndefined();
  });

  it("collects repeated --path options in order", () => {
    const config = parseConfig(["--disk-id=d", "--path=/mnt/archil/bin", "--path=$PATH", "--path=/opt/x"], env);
    expect(config.path).toEqual(["/mnt/archil/bin", "$PATH", "/opt/x"]);
  });

  it("splits ARCHIL_MCP_PATH on colons, below the option", () => {
    expect(parseConfig(["--disk-id=d"], { ...env, ARCHIL_MCP_PATH: "$PATH:/mnt/archil/bin" }).path).toEqual([
      "$PATH",
      "/mnt/archil/bin",
    ]);
    expect(
      parseConfig(["--disk-id=d", "--path=/only"], { ...env, ARCHIL_MCP_PATH: "$PATH:/mnt/archil/bin" }).path,
    ).toEqual(["/only"]);
  });

  it("applies the path to the shell too", () => {
    expect(parseShellConfig(["--disk-id=d", "--path=/a"], env).config.path).toEqual(["/a"]);
  });

  it.each([
    [["--path=bin"], '--path entry "bin" must be an absolute guest path.'],
    [["--path=/a:/b"], '--path entry "/a:/b" contains ":"; give each directory as its own entry.'],
    [["--path=$HOME/bin"], '--path entry "$HOME/bin" uses "$": only the exact entry "$PATH" is expanded.'],
    [[`--path=${BRACED_PATH}`], `--path entry "${BRACED_PATH}" uses "$": only the exact entry "$PATH" is expanded.`],
    [["--path=$PATH", "--path=$PATH"], '--path may contain "$PATH" only once.'],
  ])("rejects %j", (flags, message) => {
    expect(() => parseConfig(["--disk-id=d", ...flags], env)).toThrow(new ConfigError(message));
  });

  it("rejects an empty entry in ARCHIL_MCP_PATH", () => {
    expect(() => parseConfig(["--disk-id=d"], { ...env, ARCHIL_MCP_PATH: "/a::/b" })).toThrow(
      new ConfigError("ARCHIL_MCP_PATH contains an empty entry."),
    );
  });
});

describe("file owner", () => {
  it("is unset by default, so root owns files written through the object API", () => {
    expect(parseConfig(["--disk-id=d"], env).fileOwner).toBeUndefined();
  });

  it("takes both IDs from options, the environment or a config file, for the server, shell and cp", () => {
    expect(parseConfig(["--disk-id=d", "--file-uid=1000", "--file-gid=100"], env).fileOwner).toEqual({
      uid: 1000,
      gid: 100,
    });
    expect(
      parseShellConfig(["--disk-id=d"], { ...env, ARCHIL_MCP_FILE_UID: "0", ARCHIL_MCP_FILE_GID: "65535" }).config
        .fileOwner,
    ).toEqual({ uid: 0, gid: 65_535 });
    expect(
      parseCopyConfig(["--disk-id=d", "--file-uid", "1000", "--file-gid=1000", "a", "archil:b"], env).connection
        .fileOwner,
    ).toEqual({ uid: 1000, gid: 1000 });
    const directory = mkdtempSync(join(tmpdir(), "archil-mcp-owner-"));
    writeFileSync(join(directory, "archil-mcp.json"), JSON.stringify({ diskId: "d", fileUid: 501, fileGid: 20 }));
    expect(parseConfig([], env, directory).fileOwner).toEqual({ uid: 501, gid: 20 });
    // An option still overrides the file, one ID at a time.
    expect(parseConfig(["--file-gid=21"], env, directory).fileOwner).toEqual({ uid: 501, gid: 21 });
  });

  it.each([
    [["--file-uid=1000"], "--file-uid needs --file-gid as well: set both the owning user and group IDs, or neither."],
    [["--file-gid=1000"], "--file-gid needs --file-uid as well: set both the owning user and group IDs, or neither."],
    [["--file-uid=-1", "--file-gid=0"], "--file-uid must be an integer from 0 to 65535."],
    [["--file-uid=65536", "--file-gid=0"], "--file-uid must be an integer from 0 to 65535."],
    [["--file-uid=1000", "--file-gid=x"], "--file-gid must be an integer from 0 to 65535."],
  ])("rejects %j", (flags, message) => {
    expect(() => parseConfig(["--disk-id=d", ...flags], env)).toThrow(new ConfigError(message));
  });
});

describe("command user", () => {
  const owner = ["--disk-id=d", "--file-uid=1000", "--file-gid=1001"];

  it("runs commands as root by default, even with a file owner", () => {
    expect(parseConfig(owner, env).commandUser).toBeUndefined();
    expect(parseConfig([...owner, "--command-user=root"], env).commandUser).toBeUndefined();
  });

  it("runs commands as the file owner from an option, the environment, a config file, and in the shell", () => {
    expect(parseConfig([...owner, "--command-user=file-owner"], env).commandUser).toEqual({ uid: 1000, gid: 1001 });
    expect(parseShellConfig(owner, { ...env, ARCHIL_MCP_COMMAND_USER: "file-owner" }).config.commandUser).toEqual({
      uid: 1000,
      gid: 1001,
    });
    const directory = mkdtempSync(join(tmpdir(), "archil-mcp-command-user-"));
    writeFileSync(
      join(directory, "archil-mcp.json"),
      JSON.stringify({ diskId: "d", fileUid: 501, fileGid: 20, commandUser: "file-owner" }),
    );
    expect(parseConfig([], env, directory).commandUser).toEqual({ uid: 501, gid: 20 });
    expect(parseConfig(["--command-user=root"], env, directory).commandUser).toBeUndefined();
  });

  it.each([
    [
      ["--disk-id=d", "--command-user=file-owner"],
      "--command-user is file-owner, which needs --file-uid and --file-gid (fileUid and fileGid) to name the account.",
    ],
    [[...owner, "--command-user=node"], '--command-user must be root or file-owner, not "node".'],
    [[...owner, "--command-user=1000:1001"], '--command-user must be root or file-owner, not "1000:1001".'],
  ])("rejects %j", (flags, message) => {
    expect(() => parseConfig(flags, env)).toThrow(new ConfigError(message));
  });

  it("rejects a config file value other than root or file-owner", () => {
    const directory = mkdtempSync(join(tmpdir(), "archil-mcp-command-user-"));
    const file = join(directory, "archil-mcp.json");
    writeFileSync(file, JSON.stringify({ diskId: "d", commandUser: "admin" }));
    expect(() => parseConfig([], env, directory)).toThrow(
      new ConfigError(`commandUser (from ${file}) must be one of root, file-owner.`),
    );
  });
});

describe("USAGE", () => {
  it("names the pinned default image and documents every option the parser accepts", () => {
    expect(USAGE).toContain(DEFAULT_BASE_IMAGE);
    for (const option of [
      "--disk-id",
      "--region",
      "--base-url",
      "--s3-base-url",
      "--base-image",
      "--image-id",
      "--workdir",
      "--tools-dir",
      "--path",
      "--vcpu-count",
      "--mem-size-mib",
      "--timeout-seconds",
      "--max-concurrent-executions",
      "--max-wait-seconds",
      "--state-dir",
      "--spool-dir",
      "--log",
    ])
      expect(USAGE).toContain(`${option}=`);
  });
});

describe("parseShellConfig", () => {
  it("adds --command and gives the shell its own default state directory", () => {
    const parsed = parseShellConfig(["--disk-id=dsk-1", "--command=ls -la"], { ...env, XDG_STATE_HOME: "/xdg" });
    expect(parsed.command).toBe("ls -la");
    expect(parsed.config.stateDir).toBe("/xdg/archil-mcp/dsk-1-shell");
    expect(parseConfig(["--disk-id=dsk-1"], { ...env, XDG_STATE_HOME: "/xdg" }).stateDir).toBe("/xdg/archil-mcp/dsk-1");
  });

  it("uses an explicit state directory as given and applies every server option", () => {
    const parsed = parseShellConfig(["--disk-id=dsk-1", "--state-dir=./s", "--vcpu-count=4"], env, "/work");
    expect(parsed.command).toBeUndefined();
    expect(parsed.config.stateDir).toBe("/work/s");
    expect(parsed.config.vcpuCount).toBe(4);
    expect(parseShellConfig(["--disk-id=dsk-1"], { ...env, ARCHIL_MCP_STATE_DIR: "/st" }).config.stateDir).toBe("/st");
  });

  it("rejects --command for the server and a repeated or empty --command", () => {
    expect(() => parseConfig(["--disk-id=d", "--command=ls"], env)).toThrow("unknown option --command.");
    expect(() => parseShellConfig(["--disk-id=d", "--command=a", "--command=b"], env)).toThrow(
      "--command was given more than once.",
    );
    expect(() => parseShellConfig(["--disk-id=d", "--command="], env)).toThrow("--command requires a nonempty value.");
  });

  it("returns help before checking credentials", () => {
    expect(() => parseShellConfig(["--help"], {})).toThrow(HelpRequested);
  });
});

describe("parseCopyConfig", () => {
  const copyEnv = { ...env, ARCHIL_DISK_ID: "dsk-env" } as const;

  it("applies defaults and resolves the connection from the environment", () => {
    const parsed = parseCopyConfig(["a", "archil:b"], copyEnv);
    expect(parsed.operands).toEqual(["a", "archil:b"]);
    expect(parsed.options).toEqual({
      recursive: false,
      preserve: false,
      noClobber: false,
      dereference: false,
      dryRun: false,
      quiet: false,
      verbose: false,
      parallel: 8,
      excludes: [],
    });
    expect(parsed.connection).toMatchObject({
      apiKey: "key-test",
      diskId: "dsk-env",
      region: "aws-us-east-1",
      s3BaseUrl: "https://s3.green.us-east-1.aws.prod.archil.com",
    });
  });

  it("reads bundled short flags, -j in either form and long flags", () => {
    expect(parseCopyConfig(["-rpvL", "-j4", "a", "archil:b"], copyEnv).options).toMatchObject({
      recursive: true,
      preserve: true,
      verbose: true,
      dereference: true,
      parallel: 4,
    });
    expect(parseCopyConfig(["-Rnj", "12", "a", "archil:b"], copyEnv).options).toMatchObject({
      recursive: true,
      noClobber: true,
      parallel: 12,
    });
    expect(parseCopyConfig(["-j", "3", "a", "archil:b"], copyEnv).options.parallel).toBe(3);
    expect(
      parseCopyConfig(
        ["--recursive", "--no-clobber", "--dry-run", "--quiet", "--parallel=64", "a", "archil:b"],
        copyEnv,
      ).options,
    ).toMatchObject({ recursive: true, noClobber: true, dryRun: true, quiet: true, parallel: 64 });
    expect(parseCopyConfig(["--parallel", "2", "a", "archil:b"], copyEnv).options.parallel).toBe(2);
  });

  it("collects repeated --exclude values in order, in both spellings", () => {
    expect(
      parseCopyConfig(["--exclude=*.log", "--exclude", "node_modules", "a", "archil:b"], copyEnv).options.excludes,
    ).toEqual(["*.log", "node_modules"]);
  });

  it("treats everything after -- and a lone - as operands", () => {
    expect(parseCopyConfig(["-", "archil:b"], copyEnv).operands).toEqual(["-", "archil:b"]);
    expect(parseCopyConfig(["-r", "--", "-weird", "--help", "archil:b"], copyEnv)).toMatchObject({
      operands: ["-weird", "--help", "archil:b"],
      options: { recursive: true },
    });
  });

  it("accepts connection options as --name=value or --name value", () => {
    const parsed = parseCopyConfig(["--disk-id", "dsk-cli", "--region=aws-eu-west-1", "a", "archil:b"], {
      ...copyEnv,
      ARCHIL_REGION: "aws-us-west-2",
    });
    expect(parsed.connection).toMatchObject({
      diskId: "dsk-cli",
      region: "aws-eu-west-1",
      s3BaseUrl: "https://s3.green.eu-west-1.aws.prod.archil.com",
    });
    expect(
      parseCopyConfig(
        ["--base-url", "https://control.example.test", "--s3-base-url=https://s3.example.test/", "a", "archil:b"],
        copyEnv,
      ).connection,
    ).toMatchObject({ baseUrlOverride: "https://control.example.test", s3BaseUrl: "https://s3.example.test" });
  });

  it.each([
    [["a"], "give at least one SOURCE and a DEST"],
    [["-qv", "a", "archil:b"], "choose one of --quiet and --verbose."],
    [["-x", "a", "archil:b"], "unknown option -x."],
    [["--state-dir=/s", "a", "archil:b"], "unknown option --state-dir."],
    [["--recursive=yes", "a", "archil:b"], "--recursive takes no value."],
    [["--parallel=0", "a", "archil:b"], "--parallel must be an integer from 1 to 64."],
    [["-j65", "a", "archil:b"], "--parallel must be an integer from 1 to 64."],
    [["a", "archil:b", "-j"], "-j requires a value."],
    [["a", "archil:b", "--exclude"], "--exclude requires a value."],
    [["--exclude=", "a", "archil:b"], "--exclude requires a nonempty value."],
    [["--disk-id=a", "--disk-id=b", "a", "archil:b"], "--disk-id was given more than once."],
  ])("rejects %j", (argv, message) => {
    expect(() => parseCopyConfig(argv, copyEnv)).toThrow(ConfigError);
    expect(() => parseCopyConfig(argv, copyEnv)).toThrow(message);
  });

  it("requires the API key and a disk", () => {
    expect(() => parseCopyConfig(["a", "archil:b"], { ARCHIL_DISK_ID: "dsk-1" })).toThrow("ARCHIL_API_KEY is required");
    expect(() => parseCopyConfig(["a", "archil:b"], env)).toThrow("specify an existing disk");
  });

  it("answers --help and --version before checking anything, but not after --", () => {
    expect(() => parseCopyConfig(["--help"], {})).toThrow(HelpRequested);
    expect(() => parseCopyConfig(["-h", "-qv"], {})).toThrow(HelpRequested);
    expect(() => parseCopyConfig(["--version"], {})).toThrow(VersionRequested);
    expect(() => parseCopyConfig(["--", "--help", "archil:b"], copyEnv)).not.toThrow();
  });
});

describe("the task pin window", () => {
  // The window is an internal tuning seam for tests and the live gate, never a user setting.
  const mentionsWindow = /pin.?window|task.?pin|TASK_PIN/iu;

  it("has no config file key, option or environment variable", () => {
    for (const spec of CONFIG_FILE_KEYS)
      expect(`${spec.key} ${spec.flag ?? ""} ${spec.env ?? ""} ${spec.description}`, spec.key).not.toMatch(
        mentionsWindow,
      );
    for (const usage of [USAGE, SHELL_USAGE, COPY_USAGE, CONFIG_USAGE, INIT_USAGE])
      expect(usage).not.toMatch(mentionsWindow);
    for (const name of recognisedEnvNames()) expect(name).not.toMatch(mentionsWindow);
  });

  it("is refused as a command-line option", () => {
    expect(() => parseConfig(["--disk-id=dsk-1", "--task-pin-window-ms=30000"], { ARCHIL_API_KEY: "key" })).toThrow(
      ConfigError,
    );
  });
});

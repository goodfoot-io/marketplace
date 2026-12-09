import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DomainError } from "../src/errors.js";
import {
  type BootstrapInput,
  buildBootstrap,
  markerKeyFor,
  parseMarker,
  shellQuote,
  TOOL_ENVIRONMENT,
} from "../src/runtime.js";

const HOST_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

let mount: string;
let outside: string;
beforeEach(() => {
  mount = realpathSync(mkdtempSync(join(tmpdir(), "archil-mount-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "archil-outside-")));
});
afterEach(() => {
  rmSync(mount, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  sentinel: string;
  markerKey: string;
}

function run(command: string, overrides: Partial<BootstrapInput> = {}, input?: string): Run {
  const bootstrap = buildBootstrap({
    executionId: "exe-test",
    command,
    cwd: mount,
    envOverrides: {},
    stdinOpen: false,
    toolsDir: `${mount}/.tools`,
    mountRoot: mount,
    ...overrides,
  });
  // The provider launches with the image environment plus the bootstrap's own launch map.
  const env = { PATH: HOST_PATH, ...bootstrap.env };
  const result = spawnSync("/usr/bin/dash", ["-c", bootstrap.script], {
    env,
    input: input ?? "piped-input\n",
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    sentinel: bootstrap.sentinel,
    markerKey: bootstrap.markerKey,
  };
}

describe("buildBootstrap", () => {
  it("exports shared-tool defaults and prefixes the image PATH", () => {
    const result = run('env | sort | grep -E "^(NPM_|UV_|CARGO_|PATH=)"');
    const tools = `${mount}/.tools`;
    for (const [name, relative] of TOOL_ENVIRONMENT) expect(result.stdout).toContain(`${name}=${tools}/${relative}\n`);
    expect(result.stdout).toContain(
      `PATH=${tools}/npm/bin:${tools}/uv/bin:${tools}/uv/python-bin:${tools}/cargo/bin:${HOST_PATH}\n`,
    );
    for (const directory of [
      "npm/bin",
      "cache/npm",
      "uv/tools",
      "uv/bin",
      "uv/python",
      "uv/python-bin",
      "cache/uv",
      "cargo/bin",
    ])
      expect(existsSync(join(tools, directory))).toBe(true);
    expect(result.status).toBe(0);
  });

  it("lets explicit overrides replace defaults, including PATH", () => {
    const result = run('printf "%s|%s|%s\\n" "$NPM_CONFIG_PREFIX" "$PATH" "$UV_CACHE_DIR"', {
      envOverrides: { NPM_CONFIG_PREFIX: "/custom", PATH: "/only/here:/usr/bin:/bin" },
    });
    expect(result.stdout).toBe(`/custom|/only/here:/usr/bin:/bin|${mount}/.tools/cache/uv\n`);
  });

  it("transports overrides inertly so they cannot alter bootstrap checks", () => {
    const hook = join(outside, "hook.sh");
    writeFileSync(hook, `touch ${shellQuote(join(outside, "hooked"))}\n`);
    // A Bash builtin expansion listing variable names by prefix; the user PATH has no utilities.
    const leaked = "$" + "{!ARCHIL_MCP_INTERNAL_*}";
    const result = run(`printf "%s|%s|[%s]\\n" "$PATH" "$FOO" "${leaked}"`, {
      envOverrides: { PATH: "/nowhere", BASH_ENV: hook, ENV: hook, SHELLOPTS: "xtrace", FOO: "a b\nc" },
    });
    // The user shell honours its own BASH_ENV and xtrace; the bootstrap and barrier did not.
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("/nowhere|a b\nc|[]\n");
    expect(existsSync(join(mount, ".tools/.archil-mcp/barriers/exe-test"))).toBe(true);
    expect(result.stderr).not.toContain("__amcp");
    expect(result.stderr).toContain("+ printf");
  });

  it("keeps overrides out of the launch environment's plain names", () => {
    const bootstrap = buildBootstrap({
      executionId: "e",
      command: "true",
      cwd: "/mnt/archil",
      envOverrides: { PATH: "/x", BASH_ENV: "/y" },
      stdinOpen: false,
      toolsDir: "/mnt/archil/.tools",
    });
    expect(bootstrap.env).toEqual({ ARCHIL_MCP_INTERNAL_ENV_PATH: "/x", ARCHIL_MCP_INTERNAL_ENV_BASH_ENV: "/y" });
  });

  it.each(["ARCHIL_MCP_INTERNAL_X", "1BAD", "A-B", "A=B", ""])("rejects the override name %j", (name) => {
    expect(() =>
      buildBootstrap({
        executionId: "e",
        command: "true",
        cwd: "/mnt/archil",
        envOverrides: { [name]: "v" },
        stdinOpen: false,
        toolsDir: "/mnt/archil/.tools",
      }),
    ).toThrow(DomainError);
  });

  it("closes standard input unless requested", () => {
    expect(run("cat; echo end").stdout).toBe("end\n");
    expect(run("cat; echo end", { stdinOpen: true }).stdout).toBe("piped-input\nend\n");
  });

  it("preserves the command's exit status and runs it in a fresh non-login Bash", () => {
    const result = run('echo "$0"; [ -n "$BASH_VERSION" ] && echo bash; shopt -q login_shell && echo login; exit 42');
    expect(result.status).toBe(42);
    expect(result.stdout).toBe("bash\nbash\n");
  });

  it("runs source verbatim, including quotes, parentheses and delimiter-like lines", () => {
    const source = [
      `echo "double \\"quoted\\" 'single' \\$HOME )"`,
      "cat <<'EOF'",
      "__ARCHIL_MCP_SOURCE_",
      "__ARCHIL_MCP_OUTER_deadbeef",
      ")",
      "EOF",
      "printf '%s\\n' \"$(echo nested)\"",
    ].join("\n");
    const result = run(source);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(
      `double "quoted" 'single' $HOME )\n__ARCHIL_MCP_SOURCE_\n__ARCHIL_MCP_OUTER_deadbeef\n)\nnested\n`,
    );
  });

  it("starts in the requested directory", () => {
    mkdirSync(join(mount, "project"));
    expect(run("pwd", { cwd: `${mount}/project` }).stdout).toBe(`${mount}/project\n`);
  });

  it("fails bootstrap for a missing working directory without running the command", () => {
    const result = run(`touch ${shellQuote(`${mount}/ran`)}`, { cwd: `${mount}/missing` });
    expect(result.status).toBe(125);
    expect(result.stderr.startsWith(`${result.sentinel} the working directory ${mount}/missing`)).toBe(true);
    expect(existsSync(join(mount, "ran"))).toBe(false);
    expect(result.stdout).toBe("");
  });

  it("fails bootstrap when the tools directory resolves outside the mount", () => {
    symlinkSync(outside, join(mount, "escape"));
    const result = run(`touch ${shellQuote(`${mount}/ran`)}`, { toolsDir: `${mount}/escape/tools` });
    expect(result.status).toBe(125);
    expect(result.stderr).toContain(
      `${result.sentinel} the tools directory ${mount}/escape/tools resolves outside ${mount}`,
    );
    expect(existsSync(join(mount, "ran"))).toBe(false);
  });

  it("writes a barrier marker after the command and exposes its object key", () => {
    const result = run("exit 3");
    expect(result.status).toBe(3);
    expect(result.markerKey).toBe(".tools/.archil-mcp/barriers/exe-test");
    const marker = readFileSync(join(mount, result.markerKey), "utf8");
    expect(marker).toMatch(/^sync=\d+ npm=[01] uv=[01] cargo=[01]\n$/u);
    expect(parseMarker(marker)).toBeDefined();
  });

  it("uses unguessable per-execution delimiters", () => {
    const first = buildBootstrap({
      executionId: "e",
      command: "true",
      cwd: "/mnt/archil",
      envOverrides: {},
      stdinOpen: false,
      toolsDir: "/mnt/archil/.tools",
    });
    const second = buildBootstrap({
      executionId: "e",
      command: "true",
      cwd: "/mnt/archil",
      envOverrides: {},
      stdinOpen: false,
      toolsDir: "/mnt/archil/.tools",
    });
    expect(first.sentinel).not.toBe(second.sentinel);
    expect(first.sentinel).toMatch(/^__ARCHIL_MCP_BOOTSTRAP_[0-9a-f]{32}__$/u);
  });
});

describe("helpers", () => {
  it("computes marker keys relative to the mount", () => {
    expect(markerKeyFor("/mnt/archil/.tools", "exe-1")).toBe(".tools/.archil-mcp/barriers/exe-1");
    expect(markerKeyFor("/mnt/archil/a/b", "x")).toBe("a/b/.archil-mcp/barriers/x");
  });

  it("parses barrier markers", () => {
    expect(parseMarker("sync=0 npm=1 uv=0 cargo=1\n")).toEqual({ synced: true, npm: true, uv: false, cargo: true });
    expect(parseMarker("sync=1 npm=0 uv=1 cargo=0")).toEqual({ synced: false, npm: false, uv: true, cargo: false });
    expect(parseMarker("garbage")).toBeUndefined();
    expect(parseMarker("")).toBeUndefined();
  });

  it("quotes shell words", () => {
    expect(shellQuote("plain")).toBe("'plain'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    const result = spawnSync("/usr/bin/dash", ["-c", `printf %s ${shellQuote("a'b\"c $d `e` \\")}`], {
      encoding: "utf8",
    });
    expect(result.stdout).toBe("a'b\"c $d `e` \\");
  });
});

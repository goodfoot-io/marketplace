/**
 * Runs the shell's tab completion against a local fake S3: finding the word
 * under the cursor, quoting candidates, command and path candidates, `cd`
 * directories, paths outside the disk, caching, paging, time limits and
 * failures that must complete to nothing.
 *
 * @summary Unit tests for archil-mcp shell tab completion over disk listings
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ListPage, ObjectClient } from "../src/object-client.js";
import { SHELL_BUILTINS } from "../src/shell.js";
import { completionCommandDirs, preparedLister } from "../src/shell-cli.js";
import {
  COMMON_COMMANDS,
  type CompleterOptions,
  type CompletionLister,
  currentWord,
  extendWord,
  ShellCompleter,
} from "../src/shell-completion.js";
import { FakeS3 } from "./helpers/fake-s3.js";

const ROOT = "/mnt/archil";
const TOOLS = `${ROOT}/.tools`;

let s3: FakeS3;
let client: ObjectClient;
beforeEach(async () => {
  s3 = new FakeS3();
  await s3.start();
  client = new ObjectClient({ baseUrl: s3.baseUrl, diskId: s3.diskId, apiKey: "key-test", operationBudgetMs: 5000 });
});
afterEach(async () => {
  await s3.stop();
});

function completer(overrides: Partial<CompleterOptions> = {}): ShellCompleter {
  return new ShellCompleter({
    lister: client,
    mountRoot: ROOT,
    builtins: SHELL_BUILTINS,
    commandDirs: [`${TOOLS}/npm/bin`, `${TOOLS}/cargo/bin`],
    timeoutMs: 2000,
    ...overrides,
  });
}

function listings(): number {
  return s3.requestsFor("GET").filter((request) => request.query.get("list-type") === "2").length;
}

describe("currentWord", () => {
  it("finds the command position and later words", () => {
    expect(currentWord("")).toEqual({ raw: "", value: "", quote: null, commandPosition: true, command: null });
    expect(currentWord("gi")).toMatchObject({ raw: "gi", commandPosition: true });
    expect(currentWord("cat sr")).toMatchObject({ raw: "sr", value: "sr", commandPosition: false, command: "cat" });
    expect(currentWord("cat ")).toMatchObject({ raw: "", value: "", commandPosition: false, command: "cat" });
  });

  it("starts a new command after control operators", () => {
    expect(currentWord("ls && gi")).toMatchObject({ value: "gi", commandPosition: true });
    expect(currentWord("ls | gr")).toMatchObject({ value: "gr", commandPosition: true });
    expect(currentWord("(cd x; mak")).toMatchObject({ value: "mak", commandPosition: true });
  });

  it("treats a redirection target as a path, not a command", () => {
    expect(currentWord("> ou")).toMatchObject({ value: "ou", commandPosition: false });
    expect(currentWord("sort <in")).toMatchObject({ value: "in", commandPosition: false, command: "sort" });
    expect(currentWord("echo hi >out x")).toMatchObject({ value: "x", command: "echo" });
  });

  it("removes quotes and escapes and reports an open quote", () => {
    expect(currentWord("cat my\\ fi")).toMatchObject({ raw: "my\\ fi", value: "my fi", quote: null });
    expect(currentWord("cat 'my fi")).toMatchObject({ raw: "'my fi", value: "my fi", quote: "'" });
    expect(currentWord('cat "a\\"b')).toMatchObject({ raw: '"a\\"b', value: 'a"b', quote: '"' });
    expect(currentWord("cat 'a b'c")).toMatchObject({ value: "a bc", quote: null });
  });

  it("declines expansions, assignments and a trailing backslash", () => {
    expect(currentWord("cat $HO")).toBeNull();
    expect(currentWord('cat "$HO')).toBeNull();
    expect(currentWord("cat `pw")).toBeNull();
    expect(currentWord("FOO=ba")).toBeNull();
    expect(currentWord("cat a\\")).toBeNull();
    expect(currentWord("cat '$HO")).toMatchObject({ value: "$HO", quote: "'" });
  });
});

describe("extendWord", () => {
  const word = (line: string) => {
    const found = currentWord(line);
    if (found === null) throw new Error("no word");
    return found;
  };

  it("escapes the completed rest outside quotes", () => {
    expect(extendWord(word("cat my"), "my file (1).txt", false)).toBe("my\\ file\\ \\(1\\).txt");
    expect(extendWord(word("cat my\\ "), "my file", false)).toBe("my\\ file");
  });

  it("continues an open quote and closes it on a final candidate", () => {
    expect(extendWord(word("cat 'my"), "my file's", true)).toBe("'my file'\\''s'");
    expect(extendWord(word("cat 'my"), "my dir/", false)).toBe("'my dir/");
    expect(extendWord(word('cat "my'), 'my "$x"', true)).toBe('"my \\"\\$x\\""');
  });
});

describe("ShellCompleter", () => {
  it("completes commands from built-ins, the common list and tool directories", async () => {
    s3.put(".tools/npm/bin/prettier", "x");
    s3.put(".tools/npm/bin/pnpm", "x");
    s3.put(".tools/cargo/bin/ripgrep", "x");
    const [candidates, replaced] = await completer().complete("p", ROOT);
    expect(replaced).toBe("p");
    expect(candidates).toEqual(expect.arrayContaining(["pwd", "printf", "python3", "prettier", "pnpm"]));
    expect(candidates).not.toContain("ripgrep");
    expect(candidates).toEqual([...candidates].sort());
    expect(new Set(candidates).size).toBe(candidates.length);
    expect(COMMON_COMMANDS).toContain("ls");
  });

  it("adds a space after a single command and lists every command for an empty word", async () => {
    s3.put(".tools/cargo/bin/ripgrep", "x");
    expect(await completer().complete("rip", ROOT)).toEqual([["ripgrep "], "rip"]);
    const [all] = await completer().complete("", ROOT);
    expect(all).toEqual(expect.arrayContaining(["cd", "ls", "ripgrep"]));
  });

  it("completes files and directories relative to the working directory", async () => {
    s3.put("project/src/main.ts", "x");
    s3.put("project/src/main.test.ts", "x");
    s3.put("project/scripts/build.sh", "x");
    s3.put("project/README.md", "x");
    s3.put("project/.env", "x");
    const shell = completer();
    expect(await shell.complete("cat s", `${ROOT}/project`)).toEqual([["scripts/", "src/"], "s"]);
    expect(await shell.complete("cat src/main.", `${ROOT}/project`)).toEqual([
      ["src/main.test.ts", "src/main.ts"],
      "src/main.",
    ]);
    expect(await shell.complete("cat R", `${ROOT}/project`)).toEqual([["README.md "], "R"]);
    expect(await shell.complete("cat scr", `${ROOT}/project`)).toEqual([["scripts/"], "scr"]);
  });

  it("hides dot entries unless the word starts with a dot", async () => {
    s3.put("project/.env", "x");
    s3.put("project/env.txt", "x");
    const shell = completer();
    expect((await shell.complete("cat ", `${ROOT}/project`))[0]).toEqual(["env.txt "]);
    expect((await shell.complete("cat .e", `${ROOT}/project`))[0]).toEqual([".env "]);
  });

  it("completes absolute paths, parent paths and paths at the mount root", async () => {
    s3.put("project/src/main.ts", "x");
    s3.put("other/notes.md", "x");
    const shell = completer();
    expect((await shell.complete(`cat ${ROOT}/pro`, "/"))[0]).toEqual([`${ROOT}/project/`]);
    expect((await shell.complete("cat ../oth", `${ROOT}/project`))[0]).toEqual(["../other/"]);
    expect((await shell.complete("cat o", ROOT))[0]).toEqual(["other/"]);
    expect((await shell.complete("ls /mnt/a", "/"))[0]).toEqual([]);
  });

  it("completes only directories after cd", async () => {
    s3.put("project/src/main.ts", "x");
    s3.put("project/setup.sh", "x");
    expect((await completer().complete("cd s", `${ROOT}/project`))[0]).toEqual(["src/"]);
  });

  it("completes a path in the command position when it has a slash", async () => {
    s3.put("project/scripts/build.sh", "x");
    expect((await completer().complete("./scripts/b", `${ROOT}/project`))[0]).toEqual(["./scripts/build.sh "]);
  });

  it("quotes names with spaces and continues an open quote", async () => {
    s3.put("project/my file.txt", "x");
    s3.put("project/my dir/a", "x");
    const shell = completer();
    expect((await shell.complete("cat my", `${ROOT}/project`))[0]).toEqual(["my\\ dir/", "my\\ file.txt"]);
    expect((await shell.complete("cat my\\ f", `${ROOT}/project`))[0]).toEqual(["my\\ file.txt "]);
    expect((await shell.complete("cat 'my f", `${ROOT}/project`))[0]).toEqual(["'my file.txt' "]);
    expect((await shell.complete('cat "my d', `${ROOT}/project`))[0]).toEqual(['"my dir/']);
  });

  it("offers nothing outside the disk, for home paths and for expansions", async () => {
    s3.put("etc/passwd", "x");
    const shell = completer();
    expect(await shell.complete("cat /etc/pa", ROOT)).toEqual([[], "/etc/pa"]);
    expect(await shell.complete("cat ../../etc/p", `${ROOT}/x`)).toEqual([[], "../../etc/p"]);
    expect(await shell.complete("cat ~/x", ROOT)).toEqual([[], "~/x"]);
    expect(await shell.complete("cat $HOME/x", ROOT)).toEqual([[], ""]);
    expect(listings()).toBe(0);
  });

  it("reuses a fresh listing for longer prefixes and lists again once it expires", async () => {
    s3.put("project/alpha.txt", "x");
    s3.put("project/beta.txt", "x");
    let now = 1_000_000;
    const shell = completer({ now: () => now, cacheMs: 5000 });
    await shell.complete("cat ", `${ROOT}/project`);
    expect(listings()).toBe(1);
    expect((await shell.complete("cat a", `${ROOT}/project`))[0]).toEqual(["alpha.txt "]);
    expect((await shell.complete("cat be", `${ROOT}/project`))[0]).toEqual(["beta.txt "]);
    expect(listings()).toBe(1);
    now += 6000;
    s3.put("project/also.txt", "x");
    expect((await shell.complete("cat a", `${ROOT}/project`))[0]).toEqual(["alpha.txt", "also.txt"]);
    expect(listings()).toBe(2);
  });

  it("follows continuation pages", async () => {
    for (let index = 0; index < 5; index++) s3.put(`many/file-${index}`, "x");
    const paged: CompletionLister = { list: (options) => client.list({ ...options, maxKeys: 2 }) };
    const [candidates] = await completer({ lister: paged }).complete("cat f", `${ROOT}/many`);
    expect(candidates).toEqual(["file-0", "file-1", "file-2", "file-3", "file-4"]);
  });

  it("offers nothing when the listing fails or exceeds the time limit", async () => {
    s3.put("project/alpha.txt", "x");
    const failing: CompletionLister = { list: () => Promise.reject(new Error("boom")) };
    expect(await completer({ lister: failing }).complete("cat a", `${ROOT}/project`)).toEqual([[], "a"]);

    const slow: CompletionLister = {
      list: (options) =>
        new Promise<ListPage>((_, reject) => {
          options.budget?.signal().addEventListener("abort", () => reject(new Error("aborted")));
        }),
    };
    const started = Date.now();
    expect(await completer({ lister: slow, timeoutMs: 50 }).complete("cat a", `${ROOT}/project`)).toEqual([[], "a"]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("still offers built-in and common commands when a tool directory cannot be listed", async () => {
    const failing: CompletionLister = { list: () => Promise.reject(new Error("boom")) };
    expect((await completer({ lister: failing }).complete("pw", ROOT))[0]).toEqual(["pwd "]);
  });

  it("answers readline through the callback form with the current directory", async () => {
    s3.put("project/alpha.txt", "x");
    let cwd = ROOT;
    const callback = completer().readlineCompleter(() => cwd);
    cwd = `${ROOT}/project`;
    const result = await new Promise<[string[], string]>((resolve) => callback("cat al", (_, value) => resolve(value)));
    expect(result).toEqual([["alpha.txt "], "al"]);
  });
});

describe("completionCommandDirs", () => {
  const toolsDir = "/mnt/archil/.tools";
  const tools = ["npm/bin", "corepack/bin", "uv/bin", "uv/python-bin", "cargo/bin"].map(
    (entry) => `${toolsDir}/${entry}`,
  );

  it("lists the shared tool directories when path is unset", () => {
    expect(completionCommandDirs({ toolsDir })).toEqual(tools);
  });

  it("follows the path setting, expanding the placeholder to the tool directories", () => {
    expect(completionCommandDirs({ toolsDir, path: ["/mnt/archil/bin", "$PATH", "/usr/local/bin"] })).toEqual([
      "/mnt/archil/bin",
      ...tools,
      "/usr/local/bin",
    ]);
  });

  it("drops the tool directories when path replaces PATH", () => {
    expect(completionCommandDirs({ toolsDir, path: ["/mnt/archil/bin"] })).toEqual(["/mnt/archil/bin"]);
  });
});

describe("preparedLister", () => {
  it("lists through the backend once it is ready", async () => {
    s3.put("docs/readme.md", "x");
    const shell = completer({ lister: preparedLister(async () => client) });
    expect(await shell.complete("cat docs/re", ROOT)).toEqual([["docs/readme.md "], "docs/re"]);
  });

  it("completes to nothing within the time limit while the backend is still preparing", async () => {
    let listed = false;
    const never = new Promise<CompletionLister>(() => {});
    const shell = completer({
      timeoutMs: 50,
      lister: preparedLister(async () => {
        listed = true;
        return never;
      }),
    });
    const started = Date.now();
    expect(await shell.complete("cat docs/re", ROOT)).toEqual([[], "docs/re"]);
    expect(listed).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("completes to nothing when preparation failed", async () => {
    const shell = completer({
      lister: preparedLister(async () => {
        throw new Error("the key was rejected");
      }),
    });
    expect(await shell.complete("cat docs/re", ROOT)).toEqual([[], "docs/re"]);
  });
});

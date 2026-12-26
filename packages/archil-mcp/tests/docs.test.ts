import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BLOCK_FILES,
  fillBlocks,
  renderConfigHelp,
  renderConfigKeys,
  renderConfigSchema,
  renderCopyHelp,
  renderEnvNames,
  renderErrors,
  renderInitHelp,
  renderShellHelp,
  renderTools,
  WHOLE_FILES,
} from "../scripts/docs/render.js";
import { CONFIG_USAGE, COPY_USAGE, INIT_USAGE, SHELL_USAGE } from "../src/config.js";
import { CONFIG_FILE_KEYS } from "../src/config-file.js";
import { TOOL_NAMES } from "../src/contracts.js";
import { recognisedEnvNames } from "../src/env-file.js";
import { DEFAULT_RECOVERY } from "../src/errors.js";
import { signalExitReason, signalledExitReason } from "../src/execution-manager.js";
import { PATH_OVERRIDE_REFUSAL } from "../src/runtime.js";

/**
 * Fails when a generated documentation block or whole generated file differs
 * from what the renderers produce from the current source, and checks that
 * every tool, config key, env variable and error code is represented.
 *
 * @summary Staleness tests for generated README, docs and schema content
 */

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const REGENERATE = "out of date; run: yarn workspace @goodfoot/archil-mcp run docs";

describe("generated documentation", () => {
  it.each(BLOCK_FILES)("%s has current generated blocks", (file) => {
    const current = read(file);
    expect(fillBlocks(current, file) === current, `${file} is ${REGENERATE}`).toBe(true);
  });

  it.each(Object.keys(WHOLE_FILES))("%s is current", (file) => {
    const render = WHOLE_FILES[file];
    expect(render !== undefined && render() === read(file), `${file} is ${REGENERATE}`).toBe(true);
  });

  it("documents every tool and every error code", () => {
    const tools = renderTools();
    for (const name of TOOL_NAMES) expect(tools).toContain(`### \`${name}\``);
    const errors = renderErrors();
    for (const code of Object.keys(DEFAULT_RECOVERY)) expect(errors).toContain(`| \`${code}\` |`);
  });

  it("points an unusable output cursor at the latest result's cursor in either form, not a replay from the start", () => {
    const row = renderErrors()
      .split("\n")
      .find((line) => line.startsWith("| `CURSOR_INVALID` |"));
    expect(row).toContain("beyond the retained output");
    expect(row).toContain(
      "the cursor from the latest result for this execution (on its first line, or next on its Page: line when verbose)",
    );
    expect(row).not.toContain("restartCursor");
  });

  it("points a capacity refusal at list_processes and terminate_process, not at waiting for any execution", () => {
    const row = renderErrors()
      .split("\n")
      .find((line) => line.startsWith("| `CAPACITY_EXCEEDED` |"));
    expect(row).toContain("list_processes");
    expect(row).toContain("terminate_process");
    expect(row).toContain("frees its slot by itself");
    expect(row).not.toContain("Wait for an active execution to finish");
  });

  it("renders the shell help verbatim for a shell-help block", () => {
    expect(renderShellHelp()).toBe(`\`\`\`text\n${SHELL_USAGE}\n\`\`\``);
    expect(
      fillBlocks("<!-- BEGIN GENERATED: shell-help (yarn run docs) -->\n<!-- END GENERATED: shell-help -->", "x.md"),
    ).toContain(SHELL_USAGE);
  });

  it("renders the copy help verbatim for a copy-help block", () => {
    expect(renderCopyHelp()).toBe(`\`\`\`text\n${COPY_USAGE}\n\`\`\``);
    expect(
      fillBlocks("<!-- BEGIN GENERATED: copy-help (yarn run docs) -->\n<!-- END GENERATED: copy-help -->", "x.md"),
    ).toContain(COPY_USAGE);
  });

  it("renders the config help verbatim and a row for every config key", () => {
    expect(renderConfigHelp()).toBe(`\`\`\`text\n${CONFIG_USAGE}\n\`\`\``);
    const table = renderConfigKeys();
    for (const spec of CONFIG_FILE_KEYS) expect(table).toContain(`| \`${spec.key}\` |`);
  });

  it("renders the init help verbatim for an init-help block", () => {
    expect(renderInitHelp()).toBe(`\`\`\`text\n${INIT_USAGE}\n\`\`\``);
  });

  it("lists every variable an env file may set", () => {
    const table = renderEnvNames();
    for (const name of recognisedEnvNames()) expect(table).toContain(`| \`${name}\` |`);
  });

  it("generates a closed config schema with every key, its bounds and the image exclusion", () => {
    const schema: unknown = JSON.parse(renderConfigSchema());
    expect(schema).toMatchObject({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      additionalProperties: false,
      not: { required: ["baseImage", "imageId"] },
      properties: { $schema: { type: "string" }, cp: { type: "object", additionalProperties: false } },
    });
    for (const spec of CONFIG_FILE_KEYS) {
      const path = spec.key.startsWith("cp.")
        ? ["properties", "cp", "properties", spec.key.slice(3)]
        : ["properties", spec.key];
      const expected =
        spec.type === "integer"
          ? {
              type: "integer",
              minimum: spec.minimum,
              ...(spec.maximum === undefined ? {} : { maximum: spec.maximum }),
            }
          : spec.type === "string map"
            ? { type: "object", maxProperties: 128, additionalProperties: { type: "string" } }
            : { type: spec.type === "string[]" ? "array" : "string" };
      expect(schema).toHaveProperty(path, expect.objectContaining(expected));
    }
  });

  it("rejects an unknown generated block", () => {
    expect(() =>
      fillBlocks("<!-- BEGIN GENERATED: nope (yarn run docs) -->\n<!-- END GENERATED: nope -->", "x.md"),
    ).toThrow('x.md: unknown generated block "nope".');
  });
});

describe("checkout release, holders and the file-tool wait", () => {
  it("publishes includeCheckouts and both checkoutWaitSeconds parameters in the generated tool docs", () => {
    const tools = renderTools();
    const section = (name: string) => tools.slice(tools.indexOf(`### \`${name}\``)).split("\n### ")[0] ?? "";
    expect(section("list_processes")).toContain("| `includeCheckouts` |");
    expect(section("write_file")).toContain("| `checkoutWaitSeconds` |");
    expect(section("edit_file")).toContain("| `checkoutWaitSeconds` |");
  });

  it("explains the hold states, the holder listing and the wait in the results guide and the skill", () => {
    const results = read("docs/results.md");
    for (const token of ["releasing", "released", "release unconfirmed", "includeCheckouts", "listing unavailable"])
      expect(results, token).toContain(token);
    const skill = read("skills/archil-mcp/references/checkouts-and-git.md");
    for (const token of ["released", "includeCheckouts", "checkoutWaitSeconds", "expectedEtag"])
      expect(skill, token).toContain(token);
    expect(read("CHANGELOG.md")).toContain("includeCheckouts");
  });
});

describe("hand-written signal and PATH prose", () => {
  it("quotes the signal reasons and the PATH refusal exactly as the server words them", () => {
    const readme = read("README.md");
    const results = read("docs/results.md");
    const bus = signalExitReason(135) ?? "missing";
    expect(readme).toContain(`Exited with code 135 in 2.0s: ${bus}\``);
    expect(results).toContain(`\`${signalledExitReason(false)}\``);
    expect(results).toContain(
      `\`${(signalExitReason(141) ?? "missing").slice("Killed by SIGPIPE (signal 13), reported as exit code 141".length)}\``,
    );
    expect(read("docs/configuration.md")).toContain(`\`${PATH_OVERRIDE_REFUSAL}\``);
    // The wrapper does add start-failure text before the command runs; the docs must not claim otherwise.
    expect(readme).not.toContain("never writes to the command's stderr");
  });
});

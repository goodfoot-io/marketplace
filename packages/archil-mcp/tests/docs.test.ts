import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BLOCK_FILES,
  fillBlocks,
  renderCopyHelp,
  renderErrors,
  renderShellHelp,
  renderTools,
  WHOLE_FILES,
} from "../scripts/docs/render.js";
import { COPY_USAGE, SHELL_USAGE } from "../src/config.js";
import { TOOL_NAMES } from "../src/contracts.js";
import { DEFAULT_RECOVERY } from "../src/errors.js";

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

  it("rejects an unknown generated block", () => {
    expect(() =>
      fillBlocks("<!-- BEGIN GENERATED: nope (yarn run docs) -->\n<!-- END GENERATED: nope -->", "x.md"),
    ).toThrow('x.md: unknown generated block "nope".');
  });
});

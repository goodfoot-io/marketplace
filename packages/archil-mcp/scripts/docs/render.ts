/**
 * Renders the documentation that mirrors source: the tool reference (from the
 * published input schemas, descriptions and annotations), the `--help` text,
 * the error-code table and a `tools/list` snapshot. Hand-written prose lives in
 * the target files outside the generated blocks and in ./guide.ts.
 *
 * @summary Renderers for the generated documentation blocks and whole-file outputs
 */
import { z } from "zod";
import {
  CONFIG_USAGE,
  COPY_USAGE,
  DEFAULT_LIMITS,
  INIT_USAGE,
  parseConfig,
  SHELL_USAGE,
  USAGE,
} from "../../src/config.js";
import {
  ARCHIL_ENV_PREFIX,
  CONFIG_FILE_KEYS,
  CONFIG_FILE_NAME,
  type ConfigKeySpec,
  ENV_NAME,
} from "../../src/config-file.js";
import {
  buildInputSchemas,
  type StartupDefaults,
  TOOL_DESCRIPTIONS,
  TOOL_NAMES,
  type ToolName,
} from "../../src/contracts.js";
import { API_KEY_ENV } from "../../src/env-file.js";
import { DEFAULT_RECOVERY, type ErrorCode } from "../../src/errors.js";
import { ANNOTATIONS, MAX_RESULT_SIZE_CHARS } from "../../src/server.js";
import { ERROR_MEANINGS, TOOL_EXPLANATIONS } from "./guide.js";

type JsonObject = Record<string, unknown>;

/** The CLI's own defaults for startup-configurable parameters, read by parsing a minimal configuration. */
const STARTUP_DEFAULTS: StartupDefaults = (() => {
  const { vcpuCount, memSizeMib, timeoutSeconds } = parseConfig(
    ["--disk-id=documentation", "--no-env-file"],
    { ARCHIL_API_KEY: "key-documentation", HOME: "/" },
    "/",
  );
  return { vcpuCount, memSizeMib, timeoutSeconds };
})();
/** A second set, used only to detect which parameter defaults follow startup options. */
const PROBE_DEFAULTS: StartupDefaults = {
  vcpuCount: STARTUP_DEFAULTS.vcpuCount + 1,
  memSizeMib: STARTUP_DEFAULTS.memSizeMib + 1,
  timeoutSeconds: STARTUP_DEFAULTS.timeoutSeconds + 1,
};

/**
 * The JSON Schema that `tools/list` publishes for one tool's input.
 *
 * @param name - Tool whose input schema is converted
 * @param defaults - Startup-configurable defaults baked into the schema; the CLI's own defaults unless overridden
 * @returns JSON Schema (input side) for the tool's parameters
 */
export function publishedInputSchema(name: ToolName, defaults: StartupDefaults = STARTUP_DEFAULTS): JsonObject {
  return z.toJSONSchema(buildInputSchemas(defaults)[name], { io: "input" }) as JsonObject;
}

const ERROR_CODES = Object.keys(DEFAULT_RECOVERY) as ErrorCode[];

function asObject(value: unknown): JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : {};
}

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function code(value: unknown): string {
  return `\`${JSON.stringify(value)}\``;
}

function count(value: unknown): string {
  return typeof value === "number" ? value.toLocaleString("en-US") : String(value);
}

/**
 * A compact type with its constraints, such as `integer, 1–32`.
 *
 * @param property - One JSON Schema property object from a published input schema
 * @returns Markdown-ready text covering type or enum values, numeric range, length and entry bounds, and name pattern
 */
function describeType(property: JsonObject): string {
  const parts: string[] = [];
  if (Array.isArray(property.enum)) parts.push(property.enum.map((entry) => code(entry)).join(" or "));
  else if (property.type === "object") {
    const values = asObject(property.additionalProperties).type ?? "value";
    parts.push(`object of ${String(values)} values`);
  } else parts.push(String(property.type));
  // JSON Schema states an integer without a limit as the largest safe one.
  if (property.minimum !== undefined && (property.maximum ?? Number.MAX_SAFE_INTEGER) === Number.MAX_SAFE_INTEGER)
    parts.push(`at least ${count(property.minimum)}`);
  else if (property.minimum !== undefined) parts.push(`${count(property.minimum)}–${count(property.maximum)}`);
  if (property.maxLength !== undefined)
    parts.push(
      property.minLength !== undefined && property.minLength !== 0
        ? `${count(property.minLength)}–${count(property.maxLength)} chars`
        : `up to ${count(property.maxLength)} chars`,
    );
  if (property.maxProperties !== undefined) parts.push(`up to ${count(property.maxProperties)} entries`);
  const names = asObject(property.propertyNames).pattern;
  if (typeof names === "string") parts.push(`names match \`${names}\``);
  return parts.join(", ");
}

/**
 * Plain-language form of the cross-field rules the schema publishes.
 *
 * @param schema - Whole-tool JSON Schema, whose `anyOf` and `not` keywords carry the cross-field rules
 * @returns One sentence per rule; empty when the schema has none
 */
function describeRules(schema: JsonObject): string[] {
  const rules: string[] = [];
  if (Array.isArray(schema.anyOf)) {
    const branches = schema.anyOf.map((branch) => {
      const object = asObject(branch);
      const [key] = (object.required as string[] | undefined) ?? [];
      const property = asObject(asObject(object.properties)[key ?? ""]);
      if (property.const !== undefined) return `\`${key}\` is ${code(property.const)}`;
      if (property.minLength !== undefined) return `\`${key}\` is non-empty`;
      return `\`${key}\` is given`;
    });
    rules.push(`At least one must hold: ${branches.join(", or ")}.`);
  }
  const not = asObject(schema.not);
  if (Array.isArray(not.required))
    rules.push(`Do not combine ${(not.required as string[]).map((key) => `\`${key}\``).join(" and ")}.`);
  return rules;
}

function renderTool(name: ToolName): string {
  const schema = publishedInputSchema(name);
  const probe = asObject(publishedInputSchema(name, PROBE_DEFAULTS).properties);
  const properties = asObject(schema.properties);
  const required = new Set((schema.required as string[] | undefined) ?? []);
  const annotation = ANNOTATIONS[name];
  const hints = [
    annotation.readOnly ? "read-only" : "changes state",
    annotation.destructive ? "destructive" : "non-destructive",
    annotation.idempotent ? "idempotent" : "not idempotent",
  ].join(", ");
  const rows = Object.entries(properties).map(([key, value]) => {
    const property = asObject(value);
    const followsStartup = JSON.stringify(asObject(probe[key]).default) !== JSON.stringify(property.default);
    const fallback =
      property.default === undefined
        ? "—"
        : followsStartup
          ? `server default, initially ${code(property.default)}`
          : code(property.default);
    const status = required.has(key) ? "**required**" : fallback;
    return `| \`${key}\` | ${cell(describeType(property))} | ${cell(status)} | ${cell(String(property.description ?? ""))} |`;
  });
  return [
    `### \`${name}\``,
    "",
    TOOL_EXPLANATIONS[name],
    "",
    `**Description** sent to the model, with title "${annotation.title}" (${hints}):`,
    "",
    `> ${TOOL_DESCRIPTIONS[name]}`,
    "",
    "| Parameter | Type | Required / default | Description |",
    "|---|---|---|---|",
    ...rows,
    ...describeRules(schema).flatMap((rule) => ["", rule]),
  ].join("\n");
}

/**
 * The tool reference: one section per tool, in `tools/list` order.
 *
 * @returns Markdown for the `tools` generated block
 */
export function renderTools(): string {
  return TOOL_NAMES.map(renderTool).join("\n\n");
}

/**
 * The `--help` output, verbatim.
 *
 * @returns Fenced text block for the `help` generated block
 */
export function renderHelp(): string {
  return ["```text", USAGE.trimEnd(), "```"].join("\n");
}

/**
 * The `archil-mcp shell --help` output, verbatim.
 *
 * @returns Fenced text block for the `shell-help` generated block
 */
export function renderShellHelp(): string {
  return ["```text", SHELL_USAGE.trimEnd(), "```"].join("\n");
}

/**
 * The `archil-mcp cp --help` output, verbatim.
 *
 * @returns Fenced text block for the `copy-help` generated block
 */
export function renderCopyHelp(): string {
  return ["```text", COPY_USAGE.trimEnd(), "```"].join("\n");
}

/**
 * The `archil-mcp config --help` output, verbatim.
 *
 * @returns Fenced text block for the `config-help` generated block
 */
export function renderConfigHelp(): string {
  return ["```text", CONFIG_USAGE.trimEnd(), "```"].join("\n");
}

/**
 * The `archil-mcp init --help` output, verbatim.
 *
 * @returns Fenced text block for the `init-help` generated block
 */
export function renderInitHelp(): string {
  return ["```text", INIT_USAGE.trimEnd(), "```"].join("\n");
}

/**
 * The variables an env file may set, with the option each one supplies.
 *
 * @returns Markdown table for the `env-names` generated block
 */
export function renderEnvNames(): string {
  const rows = [
    "| Variable | Supplies |",
    "|---|---|",
    `| \`${API_KEY_ENV}\` | The Archil API key (only from the environment or an env file) |`,
  ];
  for (const spec of CONFIG_FILE_KEYS)
    if (spec.env !== undefined)
      rows.push(`| \`${spec.env}\` | ${spec.flag === undefined ? "" : `\`${spec.flag}\` `}(\`${spec.key}\`) |`);
  return rows.join("\n");
}

/**
 * One row per config file key: its type, matching option and environment variable, default and description.
 *
 * @returns Markdown table for the `config-keys` generated block
 */
export function renderConfigKeys(): string {
  return [
    "| Key | Type | Option | Environment | Default | Project file | Description |",
    "|---|---|---|---|---|---|---|",
    ...CONFIG_FILE_KEYS.map((spec) => {
      const bounds =
        spec.minimum === undefined
          ? ""
          : spec.maximum === undefined
            ? ` (at least ${spec.minimum})`
            : ` (${spec.minimum}–${spec.maximum})`;
      return `| \`${spec.key}\` | ${spec.type}${bounds} | ${spec.flag === undefined ? "—" : `\`${spec.flag}\``} | ${
        spec.env === undefined ? "—" : `\`${spec.env}\``
      } | ${spec.default === undefined ? "—" : `\`${spec.default}\``} | ${spec.projectFile ? "yes" : "no"} | ${cell(
        spec.description,
      )} |`;
    }),
  ].join("\n");
}

/**
 * JSON Schema for archil-mcp.json, derived from CONFIG_FILE_KEYS.
 *
 * @returns Pretty-printed schema text ending in a newline, written whole to archil-mcp.schema.json
 */
export function renderConfigSchema(): string {
  const property = (spec: ConfigKeySpec): Record<string, unknown> => {
    const equivalents = [spec.flag, spec.env].filter((name) => name !== undefined);
    const description =
      equivalents.length === 0 ? spec.description : `${spec.description} Same as ${equivalents.join(" or ")}.`;
    const base: Record<string, unknown> =
      spec.type === "integer"
        ? { type: "integer", minimum: spec.minimum, maximum: spec.maximum }
        : spec.type === "string[]"
          ? { type: "array", items: { type: "string", minLength: 1 } }
          : spec.type === "string map"
            ? {
                type: "object",
                maxProperties: DEFAULT_LIMITS.envEntries,
                propertyNames: {
                  pattern: ENV_NAME.source,
                  not: { anyOf: [{ pattern: `^${ARCHIL_ENV_PREFIX}` }, { const: "PATH" }] },
                },
                additionalProperties: { type: "string" },
              }
            : spec.choices !== undefined
              ? { type: "string", enum: [...spec.choices] }
              : { type: "string", minLength: 1 };
    return { description, ...base, ...(spec.default === undefined ? {} : { default: spec.default }) };
  };
  const top: Record<string, unknown> = {
    $schema: { description: "The JSON Schema for this file, for editor completion.", type: "string" },
  };
  const cp: Record<string, unknown> = {};
  for (const spec of CONFIG_FILE_KEYS) {
    if (spec.key.startsWith("cp.")) cp[spec.key.slice(3)] = property(spec);
    else top[spec.key] = property(spec);
  }
  top.cp = {
    description: "Settings for archil-mcp cp.",
    type: "object",
    additionalProperties: false,
    properties: cp,
  };
  const schema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `https://unpkg.com/@goodfoot/archil-mcp/${CONFIG_FILE_NAME.replace(/\.json$/u, ".schema.json")}`,
    title: CONFIG_FILE_NAME,
    description:
      "Non-secret archil-mcp settings. Credentials are refused: set ARCHIL_API_KEY in the environment or in a .env.archil or .env file. A project file (./archil-mcp.json) cannot set baseUrl or s3BaseUrl.",
    type: "object",
    additionalProperties: false,
    properties: top,
    not: { required: ["baseImage", "imageId"] },
  };
  return `${JSON.stringify(schema, null, 2)}\n`;
}

/**
 * Every error code, when it is returned, and the default recovery advice sent with it.
 *
 * @returns Markdown table for the `errors` generated block
 */
export function renderErrors(): string {
  return [
    "| Code | Meaning | Default recovery advice |",
    "|---|---|---|",
    ...ERROR_CODES.map(
      (errorCode) => `| \`${errorCode}\` | ${cell(ERROR_MEANINGS[errorCode])} | ${cell(DEFAULT_RECOVERY[errorCode])} |`,
    ),
  ].join("\n");
}

/**
 * A snapshot of the tool definitions `tools/list` returns with the CLI's default startup options.
 *
 * @returns Pretty-printed JSON text ending in a newline, written whole to docs/tools.json
 */
export function renderToolsJson(): string {
  const tools = TOOL_NAMES.map((name) => {
    const annotation = ANNOTATIONS[name];
    const maxResultSizeChars = MAX_RESULT_SIZE_CHARS[name];
    return {
      name,
      title: annotation.title,
      description: TOOL_DESCRIPTIONS[name],
      annotations: {
        readOnlyHint: annotation.readOnly,
        destructiveHint: annotation.destructive,
        idempotentHint: annotation.idempotent,
        openWorldHint: true,
      },
      inputSchema: publishedInputSchema(name),
      ...(maxResultSizeChars === undefined ? {} : { _meta: { "anthropic/maxResultSizeChars": maxResultSizeChars } }),
    };
  });
  return `${JSON.stringify({ tools }, null, 2)}\n`;
}

/** Generated blocks, by id. Each target file marks where its blocks go. */
const BLOCKS: Readonly<Record<string, () => string>> = Object.freeze({
  tools: renderTools,
  help: renderHelp,
  "shell-help": renderShellHelp,
  "copy-help": renderCopyHelp,
  "config-help": renderConfigHelp,
  "init-help": renderInitHelp,
  "config-keys": renderConfigKeys,
  "env-names": renderEnvNames,
  errors: renderErrors,
});

/** Files with generated blocks, relative to the package root. */
export const BLOCK_FILES: readonly string[] = ["README.md", "docs/configuration.md", "docs/results.md"];
/** Files generated in full, relative to the package root. */
export const WHOLE_FILES: Readonly<Record<string, () => string>> = Object.freeze({
  "docs/tools.json": renderToolsJson,
  "archil-mcp.schema.json": renderConfigSchema,
});

const BLOCK_PATTERN = /(<!-- BEGIN GENERATED: ([\w-]+) \(yarn run docs\) -->\n)[\s\S]*?(<!-- END GENERATED: \2 -->)/gu;

/**
 * `text` with every generated block replaced by its current rendering.
 *
 * @param text - Contents of a target file containing BEGIN/END GENERATED markers
 * @param file - Path used only to label errors
 * @returns The text with each block's body regenerated; content outside the blocks is untouched
 * @throws {Error} When a marker names an unknown block id, or the file contains no generated blocks
 */
export function fillBlocks(text: string, file: string): string {
  let seen = 0;
  const result = text.replace(BLOCK_PATTERN, (_match, begin: string, id: string, end: string) => {
    const render = BLOCKS[id];
    if (render === undefined) throw new Error(`${file}: unknown generated block "${id}".`);
    seen++;
    return `${begin}\n${render()}\n\n${end}`;
  });
  if (seen === 0) throw new Error(`${file}: no generated blocks found.`);
  return result;
}

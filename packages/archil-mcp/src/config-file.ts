/**
 * `archil-mcp.json`: non-secret settings read from files.
 *
 * An explicit file (`--config` or ARCHIL_MCP_CONFIG) is the only file read
 * when given. Otherwise the project file `<cwd>/archil-mcp.json` is merged
 * key by key over the user file (`$XDG_CONFIG_HOME/archil-mcp.json`, or
 * `~/.config/archil-mcp.json`). Files never hold credentials: unknown keys,
 * credential-like keys and values that look like an Archil API key are
 * refused, and a project file may not set the endpoints that receive the key.
 *
 * `CONFIG_FILE_KEYS` is the single description of every setting a file may
 * carry, with its flag, environment variable, type, bounds and default; the
 * option parser, the `config` command and the generated schema all read it.
 *
 * @summary Locate, validate and merge `archil-mcp.json` config files and define the config key table
 */

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ConfigError } from "./config-error.js";

/** File name for both the project and the user file. */
export const CONFIG_FILE_NAME = "archil-mcp.json";
/** Environment variable naming an explicit config file. */
export const CONFIG_ENV = "ARCHIL_MCP_CONFIG";
const MAX_FILE_BYTES = 1024 * 1024;

export interface ConfigKeySpec {
  /** Key path in the file: a top-level name, or `cp.<name>` inside the `cp` section. */
  key: string;
  /** The command-line option that sets the same value; absent for a setting only a file can hold. */
  flag?: string;
  /** The environment variable that sets the same value, if any. */
  env?: string;
  type: "string" | "integer" | "string[]" | "string map";
  description: string;
  minimum?: number;
  /** The largest value accepted; absent when this server sets no limit. */
  maximum?: number;
  /** The only values a string setting accepts, when it is a choice. */
  choices?: readonly string[];
  /** A literal default; omitted when the default is computed or the value is required. */
  default?: string | number;
  /** A local path, resolved from the directory of the file that sets it. */
  localPath?: boolean;
  /** False for settings a project file must not set (the endpoints that receive the API key). */
  projectFile: boolean;
}

/** Every setting a config file may carry, in display order. */
export const CONFIG_FILE_KEYS: readonly ConfigKeySpec[] = Object.freeze([
  {
    key: "diskId",
    flag: "--disk-id",
    env: "ARCHIL_DISK_ID",
    type: "string",
    description: "Existing writable disk ID.",
    projectFile: true,
  },
  {
    key: "region",
    flag: "--region",
    env: "ARCHIL_REGION",
    type: "string",
    description: "Disk and compute region.",
    default: "aws-us-east-1",
    projectFile: true,
  },
  {
    key: "baseUrl",
    flag: "--base-url",
    env: "ARCHIL_BASE_URL",
    type: "string",
    description: "Control API URL (default regional). Not allowed in a project file.",
    projectFile: false,
  },
  {
    key: "s3BaseUrl",
    flag: "--s3-base-url",
    env: "ARCHIL_S3_BASE_URL",
    type: "string",
    description: "Object API URL (default regional). Not allowed in a project file.",
    projectFile: false,
  },
  {
    key: "baseImage",
    flag: "--base-image",
    env: "ARCHIL_BASE_IMAGE",
    type: "string",
    description: "Public Linux/amd64 OCI image, tag or digest. Set at most one of baseImage and imageId.",
    projectFile: true,
  },
  {
    key: "imageId",
    flag: "--image-id",
    env: "ARCHIL_IMAGE_ID",
    type: "string",
    description: "Existing Archil image with a successful build.",
    projectFile: true,
  },
  {
    key: "workdir",
    flag: "--workdir",
    env: "ARCHIL_MCP_WORKDIR",
    type: "string",
    description: "Default starting directory (absolute guest path).",
    default: "/mnt/archil",
    projectFile: true,
  },
  {
    key: "toolsDir",
    flag: "--tools-dir",
    env: "ARCHIL_MCP_TOOLS_DIR",
    type: "string",
    description: "Directory on the disk for installed tools and caches (absolute guest path).",
    default: "/mnt/archil/.tools",
    projectFile: true,
  },
  {
    key: "path",
    flag: "--path",
    env: "ARCHIL_MCP_PATH",
    type: "string[]",
    description:
      'PATH for commands: absolute guest directories in search order, with "$PATH" (at most once) standing for the default PATH, the shared tool directories then the image\'s PATH. Without "$PATH" the list replaces PATH. The option may be repeated; the variable separates entries with ":".',
    projectFile: true,
  },
  {
    key: "env",
    type: "string map",
    description:
      "Environment variables set for every command, as names mapped to values used exactly as written. A command's own env replaces a variable of the same name. ARCHIL_ names and PATH (use path) are refused.",
    projectFile: true,
  },
  {
    key: "fileUid",
    flag: "--file-uid",
    env: "ARCHIL_MCP_FILE_UID",
    type: "integer",
    description:
      "Owning user ID of the files and directories written through the object API: write_file, edit_file and cp uploads. Set together with fileGid; without both, they are owned by root.",
    minimum: 0,
    maximum: 65_535,
    projectFile: true,
  },
  {
    key: "fileGid",
    flag: "--file-gid",
    env: "ARCHIL_MCP_FILE_GID",
    type: "integer",
    description:
      "Owning group ID of the files and directories written through the object API. Set together with fileUid.",
    minimum: 0,
    maximum: 65_535,
    projectFile: true,
  },
  {
    key: "commandUser",
    flag: "--command-user",
    env: "ARCHIL_MCP_COMMAND_USER",
    type: "string",
    choices: ["root", "file-owner"],
    description:
      "Account commands run as: root, or file-owner to run them as fileUid:fileGid, so files they create get the same owner as the file tools. file-owner needs fileUid and fileGid, and an image that starts commands as root and provides setpriv.",
    default: "root",
    projectFile: true,
  },
  {
    key: "vcpuCount",
    flag: "--vcpu-count",
    env: "ARCHIL_MCP_VCPU_COUNT",
    type: "integer",
    description: "Virtual CPUs per execution.",
    minimum: 1,
    maximum: 32,
    default: 2,
    projectFile: true,
  },
  {
    key: "memSizeMib",
    flag: "--mem-size-mib",
    env: "ARCHIL_MCP_MEM_SIZE_MIB",
    type: "integer",
    description: "Memory per execution in MiB.",
    minimum: 256,
    maximum: 65_536,
    default: 4096,
    projectFile: true,
  },
  {
    key: "timeoutSeconds",
    flag: "--timeout-seconds",
    env: "ARCHIL_MCP_TIMEOUT_SECONDS",
    type: "integer",
    description: "Default execution deadline in seconds.",
    minimum: 1,
    default: 120,
    projectFile: true,
  },
  {
    key: "maxConcurrentExecutions",
    flag: "--max-concurrent-executions",
    env: "ARCHIL_MCP_MAX_CONCURRENT_EXECUTIONS",
    type: "integer",
    description: "Active executions at once.",
    minimum: 1,
    maximum: 256,
    default: 16,
    projectFile: true,
  },
  {
    key: "maxWaitSeconds",
    flag: "--max-wait-seconds",
    env: "ARCHIL_MCP_MAX_WAIT_SECONDS",
    type: "integer",
    description: "Longest wait for an observation in seconds.",
    minimum: 0,
    maximum: 50,
    default: 50,
    projectFile: true,
  },
  {
    key: "resultBytes",
    flag: "--result-bytes",
    env: "ARCHIL_MCP_RESULT_BYTES",
    type: "integer",
    description: "Largest plain-text tool result in bytes; large results are paged losslessly below this size.",
    minimum: 4096,
    maximum: 16_777_216,
    default: 40_000,
    projectFile: true,
  },
  {
    key: "stateDir",
    flag: "--state-dir",
    env: "ARCHIL_MCP_STATE_DIR",
    type: "string",
    description: "Local directory for the cleanup owner and orphan ledgers. Servers may share it.",
    localPath: true,
    projectFile: true,
  },
  {
    key: "spoolDir",
    flag: "--spool-dir",
    env: "ARCHIL_MCP_SPOOL_DIR",
    type: "string",
    description: "Local directory for execution output.",
    localPath: true,
    projectFile: true,
  },
  {
    key: "log",
    flag: "--log",
    env: "ARCHIL_MCP_LOG",
    type: "string",
    description: "Append private JSONL diagnostics to this local file.",
    localPath: true,
    projectFile: true,
  },
  {
    key: "instructions",
    type: "string",
    description:
      "Text the server sends to the client at startup after its own instructions; Claude Code adds it to the session context. Used exactly as written, without surrounding whitespace.",
    projectFile: true,
  },
  {
    key: "cp.parallel",
    flag: "--parallel",
    type: "integer",
    description: "archil-mcp cp: requests in flight at once.",
    minimum: 1,
    maximum: 64,
    default: 8,
    projectFile: true,
  },
  {
    key: "cp.exclude",
    flag: "--exclude",
    type: "string[]",
    description: "archil-mcp cp: globs to skip, applied before any --exclude options.",
    projectFile: true,
  },
] satisfies ConfigKeySpec[]);

/**
 * The table entry for `key`; throws for a key the table does not have.
 *
 * @param key - Dotted key path such as `diskId` or `cp.parallel`
 * @returns The matching specification from the key table
 * @throws {Error} When the key is not in the table, which indicates a programming error
 */
export function configKey(key: string): ConfigKeySpec {
  const spec = CONFIG_FILE_KEYS.find((entry) => entry.key === key);
  if (spec === undefined) throw new Error(`no config key ${key}`);
  return spec;
}

export type ConfigOrigin = "explicit" | "project" | "user";
export type ConfigValue = string | number | readonly string[] | Readonly<Record<string, string>>;

/** A variable name a command environment accepts. */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
/** Names `env` refuses: the server's own variables, which also cover the reserved internal prefix. */
export const ARCHIL_ENV_PREFIX = "ARCHIL_";

/** One file's validated values, keyed by key path (`diskId`, `cp.parallel`). */
export interface ConfigLayer {
  path: string;
  origin: ConfigOrigin;
  values: ReadonlyMap<string, ConfigValue>;
}

export interface ConsultedFile {
  path: string;
  origin: ConfigOrigin;
  found: boolean;
  /** For an explicit file: where it was named. */
  namedBy?: string;
}

export interface LoadedConfigFiles {
  consulted: ConsultedFile[];
  /** Highest precedence first. */
  layers: ConfigLayer[];
}

export interface ConfigFileLocations {
  project: string;
  user: string;
}

/**
 * Where the project and user files are looked for. HOME in `env` takes precedence over the OS home directory.
 *
 * @param env - Environment consulted for XDG_CONFIG_HOME and HOME; only absolute values are honoured
 * @param cwd - Working directory that holds the project file
 * @returns Absolute paths of the project and user config files
 */
export function configFileLocations(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): ConfigFileLocations {
  const xdg = env.XDG_CONFIG_HOME;
  const home = env.HOME !== undefined && isAbsolute(env.HOME) ? env.HOME : homedir();
  const userDirectory = xdg !== undefined && xdg !== "" && isAbsolute(xdg) ? xdg : join(home, ".config");
  return { project: join(cwd, CONFIG_FILE_NAME), user: join(userDirectory, CONFIG_FILE_NAME) };
}

/**
 * Read the config files that apply. With `explicit`, only that file is read
 * and it must exist; otherwise the project and user files are read when
 * present. Any unreadable or invalid file is a ConfigError.
 *
 * @param options - Lookup inputs
 * @param options.env - Environment used to locate the user file
 * @param options.cwd - Working directory for the project file and for resolving an explicit path
 * @param options.explicit - A file named by the user; when set, no other file is read
 * @param options.explicit.path - Path of the explicit file, relative to `cwd` or absolute
 * @param options.explicit.namedBy - Flag or variable that named the file, reported by the `config` command
 * @returns Validated layers, highest precedence first, and the files consulted
 * @throws {ConfigError} When an explicit file is missing, or any file is unreadable, oversized, or invalid
 */
export function loadConfigFiles(options: {
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  explicit?: { path: string; namedBy: string };
}): LoadedConfigFiles {
  if (options.explicit !== undefined) {
    const path = resolve(options.cwd, options.explicit.path);
    const text = readConfigText(path);
    if (text === null) throw new ConfigError(`config file ${path} does not exist.`);
    return {
      consulted: [{ path, origin: "explicit", found: true, namedBy: options.explicit.namedBy }],
      layers: [parseConfigFile(text, path, "explicit")],
    };
  }
  const locations = configFileLocations(options.env, options.cwd);
  const consulted: ConsultedFile[] = [];
  const layers: ConfigLayer[] = [];
  const candidates: [string, ConfigOrigin][] = [[locations.project, "project"]];
  if (locations.user !== locations.project) candidates.push([locations.user, "user"]);
  for (const [path, origin] of candidates) {
    const text = readConfigText(path);
    consulted.push({ path, origin, found: text !== null });
    if (text !== null) layers.push(parseConfigFile(text, path, origin, locations.user));
  }
  return { consulted, layers };
}

function readConfigText(path: string): string | null {
  try {
    const info = statSync(path);
    if (info.isDirectory()) throw new ConfigError(`config file ${path} is a directory.`);
    if (info.size > MAX_FILE_BYTES) throw new ConfigError(`config file ${path} is larger than 1 MiB.`);
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    // A missing discovered file is skipped; the caller reports a missing explicit one.
    if (code === "ENOENT") return null;
    throw new ConfigError(`config file ${path} could not be read (${typeof code === "string" ? code : "error"}).`);
  }
}

const CREDENTIAL_KEY = /key|token|secret|password|credential/iu;

/**
 * Validate one file's text. Values are checked for type here; ranges and
 * formats are checked by the option parser with the same validators as the
 * matching flags, so every limit has one source.
 *
 * @param text - Raw file contents
 * @param path - File path used in error messages
 * @param origin - Whether the file is explicit, project or user; project files may not set endpoints
 * @param userPath - User config path suggested in the error for a forbidden project key
 * @returns The validated layer with values keyed by dotted key path
 * @throws {ConfigError} When the text is not a JSON object, holds credentials, has unknown or forbidden keys, mistyped values, or sets both baseImage and imageId
 */
export function parseConfigFile(text: string, path: string, origin: ConfigOrigin, userPath?: string): ConfigLayer {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(
      `config file ${path} is not valid JSON: ${error instanceof Error ? error.message : "parse error"}.`,
    );
  }
  if (!isObject(parsed)) throw new ConfigError(`config file ${path} must contain a JSON object.`);
  // `instructions` is free text for the model, so it is not checked for key-shaped values.
  if (containsApiKey(Object.entries(parsed).filter(([name]) => name !== "instructions")))
    throw new ConfigError(
      `${path} must not hold credentials; set ARCHIL_API_KEY in the environment or in a .env.archil file.`,
    );

  const values = new Map<string, ConfigValue>();
  const visit = (object: Record<string, unknown>, prefix: string): void => {
    for (const [name, value] of Object.entries(object)) {
      const keyPath = prefix === "" ? name : `${prefix}.${name}`;
      if (prefix === "" && name === "$schema") {
        if (typeof value !== "string") throw new ConfigError(`$schema (from ${path}) must be a string.`);
        continue;
      }
      if (prefix === "" && name === "cp") {
        if (!isObject(value)) throw new ConfigError(`cp (from ${path}) must be an object.`);
        visit(value, "cp");
        continue;
      }
      const spec = CONFIG_FILE_KEYS.find((entry) => entry.key === keyPath);
      if (spec === undefined) {
        if (CREDENTIAL_KEY.test(name))
          throw new ConfigError(
            `${path} must not hold credentials; set ARCHIL_API_KEY in the environment or in a .env.archil file.`,
          );
        throw new ConfigError(`unknown key ${JSON.stringify(keyPath)} in ${path}.`);
      }
      if (origin === "project" && !spec.projectFile)
        throw new ConfigError(
          `${keyPath} (from ${path}) is not allowed in a project config file: endpoints decide where your API key is sent, so a file in the working directory cannot set them. Put ${keyPath} in ${userPath ?? "your user config file"} or pass --config.`,
        );
      values.set(keyPath, typed(spec, value, path));
    }
  };
  visit(parsed, "");
  if (values.has("baseImage") && values.has("imageId"))
    throw new ConfigError(`${path} sets both baseImage and imageId; select one.`);
  return { path, origin, values };
}

/**
 * The bounds of an integer setting, worded to follow "must be an integer".
 *
 * @param minimum - Smallest accepted value, if any
 * @param maximum - Largest accepted value, if any
 * @returns Text such as ` from 1 to 32` or ` of at least 1`, empty without a minimum
 */
export function integerRange(minimum: number | undefined, maximum: number | undefined): string {
  if (minimum === undefined) return "";
  return maximum === undefined ? ` of at least ${minimum}` : ` from ${minimum} to ${maximum}`;
}

function typed(spec: ConfigKeySpec, value: unknown, path: string): ConfigValue {
  const label = `${spec.key} (from ${path})`;
  switch (spec.type) {
    case "string":
      if (typeof value !== "string" || value === "") throw new ConfigError(`${label} must be a nonempty string.`);
      if (spec.choices !== undefined && !spec.choices.includes(value))
        throw new ConfigError(`${label} must be one of ${spec.choices.join(", ")}.`);
      return value;
    case "integer":
      if (typeof value !== "number" || !Number.isSafeInteger(value))
        throw new ConfigError(`${label} must be an integer${integerRange(spec.minimum, spec.maximum)}.`);
      return value;
    case "string[]": {
      if (!Array.isArray(value)) throw new ConfigError(`${label} must be an array of nonempty strings.`);
      const items: string[] = [];
      for (const item of value) {
        if (typeof item !== "string" || item === "")
          throw new ConfigError(`${label} must be an array of nonempty strings.`);
        items.push(item);
      }
      return Object.freeze(items);
    }
    case "string map":
      return environmentMap(label, value);
  }
}

/**
 * Validate an `env` map: valid variable names, none beginning `ARCHIL_` and no
 * `PATH`, and string values without NUL. Values are kept exactly as written.
 *
 * @param label - How errors name the setting and its file
 * @param value - Parsed JSON value of the key
 * @returns The map, frozen
 * @throws {ConfigError} When the value is not an object, or a name or value is invalid
 */
function environmentMap(label: string, value: unknown): Readonly<Record<string, string>> {
  if (!isObject(value)) throw new ConfigError(`${label} must be an object of variable names and string values.`);
  const map: Record<string, string> = {};
  for (const [name, item] of Object.entries(value)) {
    if (!ENV_NAME.test(name)) throw new ConfigError(`${label}: ${JSON.stringify(name)} is not a valid variable name.`);
    if (name.startsWith(ARCHIL_ENV_PREFIX))
      throw new ConfigError(
        `${label}: ${name} is refused; names beginning ${ARCHIL_ENV_PREFIX} belong to archil-mcp and Archil.`,
      );
    if (name === "PATH") throw new ConfigError(`${label}: set PATH with the path setting instead.`);
    if (typeof item !== "string") throw new ConfigError(`${label}: the value of ${name} must be a string.`);
    if (item.includes("\0")) throw new ConfigError(`${label}: the value of ${name} contains NUL.`);
    map[name] = item;
  }
  return Object.freeze(map);
}

/**
 * Whether any string anywhere in the value looks like an Archil API key.
 *
 * @param value - Parsed JSON value, searched recursively through arrays and objects
 * @returns True when a string or object key starts with `key-`
 */
function containsApiKey(value: unknown): boolean {
  if (typeof value === "string") return value.startsWith("key-");
  if (Array.isArray(value)) return value.some(containsApiKey);
  if (isObject(value))
    return Object.entries(value).some(([name, item]) => name.startsWith("key-") || containsApiKey(item));
  return false;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The directory a file-relative local path resolves from.
 *
 * @param layer - Config layer whose containing directory is wanted
 * @returns Directory containing the layer's file
 */
export function layerDirectory(layer: ConfigLayer): string {
  return dirname(layer.path);
}

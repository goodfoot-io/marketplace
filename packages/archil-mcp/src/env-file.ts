/**
 * `.env.archil` and `.env`: Archil settings, including ARCHIL_API_KEY, read
 * from dotenv files beside the project.
 *
 * The files are looked for in the directory of an explicit config file
 * (`--config` / ARCHIL_MCP_CONFIG), or else in the working directory;
 * `--env-file` names the only file to read and `--no-env-file` reads none.
 * Values feed the option resolution between the real environment and the
 * archil-mcp.json files; they never enter `process.env`.
 *
 * `.env` is shared with other programs, so only lines naming an ARCHIL_
 * variable are parsed: other names are ignored, and so are unknown ARCHIL_
 * names outside the ARCHIL_MCP_ prefix. `.env.archil` and an explicit file
 * belong to this tool alone, so every line is parsed and every name must be
 * known. Errors name the file and line, never a value.
 *
 * A file found in the working directory cannot set the endpoints that
 * receive the API key. A world-writable file is refused; one other users can
 * read draws a warning.
 */

import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ConfigError } from "./config-error.js";
import { CONFIG_ENV, CONFIG_FILE_KEYS } from "./config-file.js";

/** Files looked for, highest precedence first. */
export const ENV_FILE_NAMES = Object.freeze([".env.archil", ".env"] as const);
/** The variable holding the API key; the only secret an env file may carry. */
export const API_KEY_ENV = "ARCHIL_API_KEY";
const ENDPOINT_NAMES: ReadonlySet<string> = new Set(["ARCHIL_BASE_URL", "ARCHIL_S3_BASE_URL"]);
const MAX_FILE_BYTES = 1024 * 1024;

/**
 * How a file was found: in the working directory, beside an explicit config
 * file, or named by `--env-file`. Only `discovered` files are barred from
 * setting endpoints.
 */
export type EnvFileOrigin = "discovered" | "config" | "explicit";

export interface EnvEntry {
  value: string;
  line: number;
}

/** One file's recognised variables. */
export interface EnvFileLayer {
  path: string;
  origin: EnvFileOrigin;
  values: ReadonlyMap<string, EnvEntry>;
}

export interface ConsultedEnvFile {
  path: string;
  status: "read" | "not found" | "explicit";
}

export interface LoadedEnvFiles {
  /** Empty when env files are disabled. */
  consulted: ConsultedEnvFile[];
  /** Highest precedence first. */
  layers: EnvFileLayer[];
  /** One warning per file that other users can read. */
  warnings: string[];
  disabled: boolean;
}

/** Every variable an env file may set: the API key and each option's environment variable. */
export function recognisedEnvNames(): ReadonlySet<string> {
  const names = new Set<string>([API_KEY_ENV]);
  for (const spec of CONFIG_FILE_KEYS) if (spec.env !== undefined) names.add(spec.env);
  return names;
}

/**
 * Read the env files that apply. `explicit` (from `--env-file`) is the only
 * file read and must exist; otherwise `.env.archil` and `.env` in
 * `directory` are read when present.
 */
export function loadEnvFiles(options: {
  cwd: string;
  /** Where to look: the explicit config file's directory, or the working directory. */
  directory: string;
  /** "config" when `directory` holds an explicit config file. */
  origin: "discovered" | "config";
  explicit?: string;
  disabled?: boolean;
  platform?: NodeJS.Platform;
}): LoadedEnvFiles {
  const platform = options.platform ?? process.platform;
  if (options.disabled === true) return { consulted: [], layers: [], warnings: [], disabled: true };
  const warnings: string[] = [];
  if (options.explicit !== undefined) {
    const path = resolve(options.cwd, options.explicit);
    const text = readEnvText(path, platform, warnings);
    if (text === null) throw new ConfigError(`env file ${path} does not exist.`);
    return {
      consulted: [{ path, status: "explicit" }],
      layers: [{ path, origin: "explicit", values: parseEnvFile(text, path, "strict", "explicit") }],
      warnings,
      disabled: false,
    };
  }
  const consulted: ConsultedEnvFile[] = [];
  const layers: EnvFileLayer[] = [];
  for (const name of ENV_FILE_NAMES) {
    const path = join(options.directory, name);
    const text = readEnvText(path, platform, warnings);
    consulted.push({ path, status: text === null ? "not found" : "read" });
    if (text === null) continue;
    const mode = name === ".env" ? "shared" : "strict";
    layers.push({ path, origin: options.origin, values: parseEnvFile(text, path, mode, options.origin) });
  }
  return { consulted, layers, warnings, disabled: false };
}

/** The file's text, or null when it does not exist. Applies the permission rules first. */
function readEnvText(path: string, platform: NodeJS.Platform, warnings: string[]): string | null {
  try {
    const info = statSync(path);
    if (info.isDirectory()) throw new ConfigError(`env file ${path} is a directory.`);
    if (info.size > MAX_FILE_BYTES) throw new ConfigError(`env file ${path} is larger than 1 MiB.`);
    if (platform !== "win32") {
      if ((info.mode & 0o002) !== 0)
        throw new ConfigError(
          `env file ${path} is writable by every user, so anyone could change the API key or disk it supplies. Run chmod 600 ${path}.`,
        );
      if ((info.mode & 0o044) !== 0)
        warnings.push(`archil-mcp: warning: ${path} is readable by other users; run chmod 600 ${path}.`);
    }
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT") return null;
    throw new ConfigError(`env file ${path} could not be read (${typeof code === "string" ? code : "error"}).`);
  }
}

/**
 * Parse one env file. `strict` parses every line and requires every name to
 * be recognised; `shared` (a general-purpose `.env`) parses only lines that
 * name an ARCHIL_ variable, rejects unknown ARCHIL_MCP_ names and ignores
 * other unknown ones.
 */
export function parseEnvFile(
  text: string,
  path: string,
  mode: "strict" | "shared",
  origin: EnvFileOrigin,
): ReadonlyMap<string, EnvEntry> {
  const recognised = recognisedEnvNames();
  const values = new Map<string, EnvEntry>();
  const lines = text.split("\n");
  for (const [index, rawLine] of lines.entries()) {
    const line = index + 1;
    const where = `${path}:${line}`;
    const content = rawLine.replace(/\r$/u, "").trimStart();
    if (content === "" || content.startsWith("#")) continue;
    const body = content.replace(/^export\s+/u, "");
    if (mode === "shared" && !/^ARCHIL_[A-Za-z0-9_]*\s*=/u.test(body)) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/su.exec(body);
    if (match === null) throw new ConfigError(`${where} is not a NAME=value line.`);
    const name = match[1] ?? "";
    const value = parseValue(match[2] ?? "", where);

    if (name === CONFIG_ENV)
      throw new ConfigError(
        `${where} sets ${CONFIG_ENV}, which an env file cannot set: the config file decides where env files are read. Pass --config or set ${CONFIG_ENV} in the environment.`,
      );
    if (!recognised.has(name)) {
      if (mode === "strict" || name.startsWith("ARCHIL_MCP_"))
        throw new ConfigError(`${where} sets unknown variable ${name}.`);
      continue;
    }
    if (origin === "discovered" && ENDPOINT_NAMES.has(name))
      throw new ConfigError(
        `${where} sets ${name}, which an env file in the working directory cannot set: endpoints decide where your API key is sent. Set it in the environment, or in an env file beside a config file named with --config.`,
      );
    if (values.has(name)) throw new ConfigError(`${where} sets ${name} a second time.`);
    values.set(name, { value, line });
  }
  return values;
}

/** One value: single-quoted literal, double-quoted with \" \\ \n escapes, or bare up to a " #" comment. */
function parseValue(raw: string, where: string): string {
  const quote = raw[0];
  if (quote === "'" || quote === '"') {
    let value = "";
    let position = 1;
    for (; position < raw.length; position++) {
      const char = raw[position];
      if (char === quote) break;
      if (quote === '"' && char === "\\") {
        const next = raw[position + 1];
        if (next === '"' || next === "\\") {
          value += next;
          position++;
          continue;
        }
        if (next === "n") {
          value += "\n";
          position++;
          continue;
        }
      }
      value += char;
    }
    if (position >= raw.length) throw new ConfigError(`${where} has an unterminated ${quote} quote.`);
    const rest = raw.slice(position + 1).trim();
    if (rest !== "" && !rest.startsWith("#")) throw new ConfigError(`${where} has text after the closing quote.`);
    return value;
  }
  const comment = /\s#/u.exec(raw);
  return (comment === null ? raw : raw.slice(0, comment.index)).trim();
}

/** The directory a file-relative local path in `layer` resolves from. */
export function envLayerDirectory(layer: EnvFileLayer): string {
  return dirname(layer.path);
}

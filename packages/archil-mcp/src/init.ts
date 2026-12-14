/**
 * `archil-mcp init`: an interactive wizard that sets up the working directory.
 * It asks for the API key (hidden), the region and a disk: an existing disk ID,
 * or blank to create a new disk after confirming its name. It checks the key
 * by listing the region's disks, then writes `./archil-mcp.json` (`$schema`,
 * region, diskId) and `./.env.archil` (ARCHIL_API_KEY only, mode 600, written
 * atomically), and offers to add `.env.archil` to `.gitignore`. Existing files
 * are updated in place, keeping their other settings, and only after the
 * changes are shown and confirmed. Finally it resolves the settings exactly
 * as every command does and runs the startup control and object checks.
 *
 * @summary The interactive `archil-mcp init` setup wizard that writes archil-mcp.json and .env.archil
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  type ArchilConnection,
  ConfigError,
  INIT_USAGE,
  parseConfig,
  REGION_CONTROL_URLS,
  STORAGE_ONLY_REGIONS,
} from "./config.js";
import { CONFIG_FILE_NAME, parseConfigFile } from "./config-file.js";
import { API_KEY_ENV, parseEnvFile } from "./env-file.js";
import { errorMessage, sanitize } from "./errors.js";
import { PromptEnded, Prompter, PromptInterrupted } from "./prompt.js";

/** Where `$schema` in a written config file points. */
export const SCHEMA_URL = "https://unpkg.com/@goodfoot/archil-mcp/archil-mcp.schema.json";
/** The env file init writes the API key to. */
export const INIT_ENV_FILE = ".env.archil";
/** Exit status when the user presses Ctrl-C. */
export const INIT_INTERRUPTED_STATUS = 130;

/** A disk as the wizard shows it. */
export interface DiskSummary {
  id: string;
  name: string;
  status?: string;
}

/** The account operations init needs, bound to one API key and region. */
export interface InitAccount {
  listDisks(): Promise<DiskSummary[]>;
  /** The disk with this ID, or null when the account has none. */
  getDisk(id: string): Promise<DiskSummary | null>;
  createDisk(name: string): Promise<DiskSummary>;
}

/** Whether a name in the working directory is ignored by git. */
export type GitIgnoreStatus = "ignored" | "not ignored" | "no repository";

/** External effects of init, replaceable in tests. */
export interface InitDependencies {
  account(apiKey: string, region: string): InitAccount;
  /** The startup control and object checks for the written settings. */
  verify(connection: ArchilConnection): Promise<void>;
  gitIgnoreStatus(cwd: string, name: string): GitIgnoreStatus;
}

export interface InitProcess {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WritableStream & { isTTY?: boolean; columns?: number };
  stderr: NodeJS.WritableStream;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
}

/** The API key was refused; the wizard asks for it again. */
class KeyRejected extends Error {}

/**
 * The default effects: the `disk` SDK, the startup checks and `git check-ignore`.
 * The SDK and the startup module are loaded when first used, so `init --help`
 * and a usage error print without them.
 */
export const defaultInitDependencies: InitDependencies = {
  account(apiKey, region) {
    let loading: Promise<import("disk").Archil> | null = null;
    const client = (): Promise<import("disk").Archil> => {
      loading ??= import("disk").then(({ Archil }) => new Archil({ apiKey, region }));
      return loading;
    };
    const summary = (disk: { id: string; name: string; status: string }): DiskSummary => ({
      id: disk.id,
      name: disk.name,
      status: disk.status,
    });
    return {
      async listDisks() {
        return (await (await client()).disks.list()).map(summary);
      },
      async getDisk(id) {
        try {
          return summary(await (await client()).disks.get(id));
        } catch (error) {
          // The service answers 400 for an ID it cannot parse and 404 for one it does not have.
          const { classify } = await import("./adapters/archil.js");
          const failure = classify(error);
          if (failure.kind === "notFound" || failure.status === 400) return null;
          throw error;
        }
      },
      async createDisk(name) {
        const { disk } = await (await client()).disks.create({ name });
        return summary(disk);
      },
    };
  },
  async verify(connection) {
    await (await import("./startup.js")).openObjectAccess(connection);
  },
  gitIgnoreStatus(cwd, name) {
    const result = spawnSync("git", ["check-ignore", "-q", "--", name], { cwd, stdio: "ignore" });
    if (result.status === 0) return "ignored";
    if (result.status === 1) return "not ignored";
    return "no repository";
  },
};

/**
 * Run `archil-mcp init` with `argv` after the `init` word.
 *
 * @param argv - Arguments after `init`; only `-h`/`--help` is accepted
 * @param io - Terminal streams, environment and working directory
 * @param deps - External effects; the real SDK and checks by default
 * @returns Exit status: 0 done, 1 a check or write failed, 2 usage error or no terminal, 130 interrupted
 */
export async function runInitCommand(
  argv: readonly string[],
  io: InitProcess,
  deps: InitDependencies = defaultInitDependencies,
): Promise<number> {
  if (argv.length === 1 && (argv[0] === "-h" || argv[0] === "--help")) {
    io.stdout.write(`${INIT_USAGE}\n`);
    return 0;
  }
  if (argv.length > 0) {
    io.stderr.write(`archil-mcp init: init takes no options; it asks for everything it needs.\n`);
    return 2;
  }
  if (io.stdin.isTTY !== true || io.stdout.isTTY !== true) {
    io.stderr.write("archil-mcp init: init is interactive; run it in a terminal.\n");
    return 2;
  }
  const prompter = new Prompter({ stdin: io.stdin, stdout: io.stdout });
  try {
    return await wizard(prompter, io, deps);
  } catch (error) {
    if (error instanceof PromptInterrupted) {
      io.stdout.write("\n");
      io.stderr.write("archil-mcp init: interrupted; nothing more was written.\n");
      return INIT_INTERRUPTED_STATUS;
    }
    if (error instanceof PromptEnded) {
      io.stdout.write("\n");
      io.stderr.write(`archil-mcp init: ${error.message}.\n`);
      return 1;
    }
    io.stderr.write(`archil-mcp init: ${sanitize(errorMessage(error))}\n`);
    return 1;
  } finally {
    prompter.close();
  }
}

/**
 * The regions init offers: every public region with compute.
 *
 * @returns Region names in the order they are listed
 */
function initRegions(): string[] {
  return Object.keys(REGION_CONTROL_URLS).filter((region) => !STORAGE_ONLY_REGIONS.has(region));
}

async function wizard(prompter: Prompter, io: InitProcess, deps: InitDependencies): Promise<number> {
  const out = (text: string): void => {
    io.stdout.write(text);
  };
  const envPath = join(io.cwd, INIT_ENV_FILE);
  const configPath = join(io.cwd, CONFIG_FILE_NAME);
  out(`Set up archil-mcp in ${io.cwd}\n`);
  out(`This writes ${CONFIG_FILE_NAME} and ${INIT_ENV_FILE} here. Press Ctrl-C to stop at any time.\n\n`);

  // Read both files first, so a broken file stops the wizard before anything is asked or created.
  const existingEnv = readExisting(envPath);
  const storedKey =
    existingEnv === null
      ? ""
      : (parseEnvFile(existingEnv, envPath, "strict", "discovered").get(API_KEY_ENV)?.value.trim() ?? "");
  const existingConfig = readExisting(configPath);
  const configObject = existingConfig === null ? null : parseConfigObject(existingConfig, configPath);

  const regions = initRegions();
  const envRegion = io.env.ARCHIL_REGION;
  const configRegion = typeof configObject?.region === "string" ? configObject.region : undefined;
  const preferredRegion = [envRegion, configRegion].find(
    (region): region is string => region !== undefined && regions.includes(region),
  );
  // Enter keeps the key already in effect: the environment's, which outranks the file, or else the stored one.
  const environmentKey = io.env[API_KEY_ENV]?.trim() ?? "";
  const keptKey: KeptKey | null =
    environmentKey !== ""
      ? { value: environmentKey, hint: `Enter uses ${API_KEY_ENV} from the environment` }
      : storedKey !== ""
        ? { value: storedKey, hint: `Enter keeps the key in ${INIT_ENV_FILE}` }
        : null;
  const configuredDisk = typeof configObject?.diskId === "string" ? configObject.diskId : undefined;

  let apiKey = "";
  let region = "";
  let disks: DiskSummary[] = [];
  let account: InitAccount | null = null;
  while (account === null) {
    apiKey = await askKey(prompter, out, keptKey);
    const regionIndex = await prompter.choose(
      "Region:",
      regions,
      Math.max(0, preferredRegion === undefined ? 0 : regions.indexOf(preferredRegion)),
    );
    region = regions[regionIndex] ?? "aws-us-east-1";
    const candidate = deps.account(apiKey, region);
    out(`Checking the key in ${region}...\n`);
    try {
      disks = await prompter.race(accountCall(() => candidate.listDisks(), region));
      account = candidate;
    } catch (error) {
      if (!(error instanceof KeyRejected)) throw error;
      out(`${error.message}\n\n`);
    }
  }

  const disk = await chooseDisk(prompter, out, account, disks, region, io.cwd, configuredDisk);

  const changes: string[] = [];
  const envText = updatedEnvText(existingEnv, apiKey);
  if (existingEnv === null) changes.push(`create ${envPath} with ${API_KEY_ENV} (mode 600)`);
  else if (envText !== existingEnv) changes.push(`update ${envPath}: replace ${API_KEY_ENV} (mode 600)`);
  else if ((statSync(envPath).mode & 0o077) !== 0) changes.push(`update ${envPath}: set mode 600`);
  const { text: configText, changes: configChanges } = updatedConfig(configObject, region, disk.id);
  if (existingConfig === null) changes.push(`create ${configPath} with region ${region} and diskId ${disk.id}`);
  else if (configChanges.length > 0) changes.push(`update ${configPath}: ${configChanges.join(", ")}`);

  let gitignore = false;
  if (deps.gitIgnoreStatus(io.cwd, INIT_ENV_FILE) === "not ignored") {
    gitignore = await prompter.confirm(
      `${INIT_ENV_FILE} holds your API key and git does not ignore it. Add it to ${join(io.cwd, ".gitignore")}?`,
      true,
    );
    if (gitignore) changes.push(`add /${INIT_ENV_FILE} to ${join(io.cwd, ".gitignore")}`);
  }

  if (changes.length === 0) out(`\n${CONFIG_FILE_NAME} and ${INIT_ENV_FILE} already hold these settings.\n`);
  else {
    out("\nChanges:\n");
    for (const change of changes) out(`  ${change}\n`);
    const overwrites =
      (existingEnv !== null && envText !== existingEnv) || (existingConfig !== null && configChanges.length > 0);
    if (!(await prompter.confirm("Write these changes?", !overwrites))) {
      out("Nothing was written.\n");
      return 1;
    }
    if (existingEnv === null || envText !== existingEnv || (statSync(envPath).mode & 0o077) !== 0)
      writeAtomic(envPath, envText, 0o600);
    if (existingConfig === null || configChanges.length > 0)
      writeAtomic(configPath, configText, existingConfig === null ? 0o644 : statSync(configPath).mode & 0o777);
    if (gitignore) appendGitignore(join(io.cwd, ".gitignore"));
    out("Written.\n");
  }

  out("\nChecking the settings as archil-mcp will read them...\n");
  const connection = parseConfig([], io.env, io.cwd);
  // The key's source is checked below; only permission warnings are worth repeating here.
  for (const warning of connection.envFileWarnings ?? []) io.stderr.write(`${sanitize(warning)}\n`);
  const overridden: string[] = [];
  if (connection.apiKeyFile !== envPath)
    overridden.push(`${API_KEY_ENV} comes from ${connection.apiKeyFile ?? "the environment"}, not ${envPath}`);
  if (connection.diskId !== disk.id) overridden.push(`the disk is ${connection.diskId}, not ${disk.id}`);
  if (connection.region !== region) overridden.push(`the region is ${connection.region}, not ${region}`);
  for (const line of overridden)
    io.stderr.write(`archil-mcp init: warning: ${line}; run archil-mcp config to see why.\n`);
  try {
    await prompter.race(deps.verify(connection));
  } catch (error) {
    const { StartupError } = await import("./startup.js");
    if (error instanceof StartupError) {
      io.stderr.write(`archil-mcp init: the files were written, but the check failed: ${sanitize(error.message)}\n`);
      return 1;
    }
    throw error;
  }

  out(`\narchil-mcp is set up for disk ${disk.name} (${disk.id}) in ${region}.\n`);
  out(`\nNext steps, from ${io.cwd}:\n`);
  out("  claude mcp add archil -- npx -y @goodfoot/archil-mcp\n");
  out("  archil-mcp shell\n");
  out("  archil-mcp config     shows every setting and where it comes from\n");
  return 0;
}

/** A key already available, offered when the user just presses Enter. */
interface KeptKey {
  value: string;
  /** What Enter does, shown inside the prompt. */
  hint: string;
}

async function askKey(prompter: Prompter, out: (text: string) => void, kept: KeptKey | null): Promise<string> {
  for (;;) {
    const key = await prompter.secret(
      kept === null ? `Archil API key (input is hidden): ` : `Archil API key (input is hidden; ${kept.hint}): `,
    );
    const chosen = key === "" ? (kept?.value ?? "") : key;
    if (chosen === "") {
      out("Enter the API key from the Archil console.\n");
      continue;
    }
    if (/[\s\p{Cc}]/u.test(chosen)) {
      out("An API key has no spaces or control characters; enter it again.\n");
      continue;
    }
    return chosen;
  }
}

/** Typed at the disk prompt to create a disk when a configured disk is the default. */
const NEW_DISK_ANSWER = "new";

async function chooseDisk(
  prompter: Prompter,
  out: (text: string) => void,
  account: InitAccount,
  disks: readonly DiskSummary[],
  region: string,
  cwd: string,
  configured: string | undefined,
): Promise<DiskSummary> {
  out("\n");
  if (disks.length === 0) out(`The account has no disks in ${region}.\n`);
  else {
    out(`Disks in ${region}:\n`);
    const width = Math.max(...disks.map((disk) => disk.id.length));
    for (const disk of disks)
      out(`  ${disk.id.padEnd(width)}  ${disk.name}${disk.status === undefined ? "" : `  (${disk.status})`}\n`);
  }
  const fallbackName = defaultDiskName(cwd);
  // The disk already in archil-mcp.json is the default, so re-running init never creates a disk by accident.
  let kept = configured;
  for (;;) {
    const answer =
      kept === undefined
        ? await prompter.ask("Disk ID (leave blank to create a new disk): ")
        : await prompter.ask(`Disk ID (Enter keeps ${kept}; type "new" to create a disk): `, kept);
    const id = kept !== undefined && answer === NEW_DISK_ANSWER ? "" : answer;
    if (id !== "") {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(id)) {
        out("A disk ID is letters, digits, '-' and '_'.\n");
        continue;
      }
      const found = await prompter.race(accountCall(() => account.getDisk(id), region));
      if (found === null) {
        out(`No disk ${id} was found in ${region}.\n`);
        if (id === kept) kept = undefined;
        continue;
      }
      return found;
    }
    const name = await prompter.ask(`Name for the new disk [${fallbackName}]: `, fallbackName);
    if (!(await prompter.confirm(`Create disk ${name} in ${region}?`, false))) continue;
    out(`Creating disk ${name}...\n`);
    try {
      const created = await prompter.race(accountCall(() => account.createDisk(name), region));
      out(`Created ${created.id}.\n`);
      return created;
    } catch (error) {
      if (error instanceof PromptInterrupted || error instanceof PromptEnded) throw error;
      out(`The disk could not be created: ${sanitize(errorMessage(error))}\n`);
    }
  }
}

/**
 * The default name offered for a new disk: `archil-mcp-` and the working
 * directory's name, reduced to letters, digits and hyphens.
 *
 * @param cwd - Working directory whose name is used
 * @returns A disk name such as `archil-mcp-my-project`
 */
export function defaultDiskName(cwd: string): string {
  const slug = basename(cwd)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 40);
  return slug === "" ? "archil-mcp" : `archil-mcp-${slug}`;
}

/**
 * Run an account call, turning a refused key into KeyRejected.
 *
 * @param call - The SDK call to run
 * @param region - Region named in the error message
 * @returns The call's result
 * @throws {KeyRejected} When the control service answers 401 or 403
 */
async function accountCall<T>(call: () => Promise<T>, region: string): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const { classify } = await import("./adapters/archil.js");
    const failure = classify(error);
    if (failure.status === 401 || failure.status === 403)
      throw new KeyRejected(`The Archil control service rejected the API key in ${region}. Check the key and region.`);
    throw new Error(`the Archil control service could not be reached in ${region}: ${failure.message}`);
  }
}

function readExisting(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw new ConfigError(`${path} could not be read (${errorMessage(error)}).`);
  }
}

function parseConfigObject(text: string, path: string): Record<string, unknown> {
  parseConfigFile(text, path, "project");
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new ConfigError(`${path} must contain one JSON object.`);
  return parsed as Record<string, unknown>;
}

/**
 * The env file text with ARCHIL_API_KEY set to `apiKey`: its line replaced in
 * place, or appended; every other line kept.
 *
 * @param existing - Current file text, or null for a new file
 * @param apiKey - Key to store
 * @returns The new file text
 */
export function updatedEnvText(existing: string | null, apiKey: string): string {
  const line = `${API_KEY_ENV}=${envValue(apiKey)}`;
  if (existing === null) return `${line}\n`;
  const lines = existing.split("\n");
  let replaced = false;
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${API_KEY_ENV}\\s*=`, "u");
  const kept = lines.map((current) => {
    if (!pattern.test(current)) return current;
    if (replaced) return current;
    replaced = true;
    const unchanged = parseEnvFile(current, "", "strict", "discovered").get(API_KEY_ENV)?.value === apiKey;
    return unchanged ? current : line;
  });
  if (replaced) return kept.join("\n");
  const body = existing === "" || existing.endsWith("\n") ? existing : `${existing}\n`;
  return `${body}${line}\n`;
}

function envValue(value: string): string {
  if (/^[A-Za-z0-9._~+/=:@-]+$/u.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  return `"${value.replace(/[\\"]/gu, (char) => `\\${char}`)}"`;
}

/**
 * The config file text with `$schema`, region and diskId set, other keys kept in order.
 *
 * @param existing - Parsed current file, or null for a new file
 * @param region - Region to store
 * @param diskId - Disk ID to store
 * @returns The new text and a description of each changed key
 */
export function updatedConfig(
  existing: Record<string, unknown> | null,
  region: string,
  diskId: string,
): { text: string; changes: string[] } {
  const next: Record<string, unknown> = { ...(existing ?? {}) };
  const changes: string[] = [];
  if (next.$schema === undefined) {
    next.$schema = SCHEMA_URL;
    if (existing !== null) changes.push("add $schema");
  }
  for (const [key, value] of [
    ["region", region],
    ["diskId", diskId],
  ] as const) {
    const previous = next[key];
    if (previous === value) continue;
    if (existing !== null)
      changes.push(previous === undefined ? `set ${key} ${value}` : `${key} ${String(previous)} -> ${value}`);
    next[key] = value;
  }
  const ordered: Record<string, unknown> = existing === null ? { $schema: next.$schema, region, diskId } : next;
  return { text: `${JSON.stringify(ordered, null, 2)}\n`, changes };
}

/**
 * Replace `path` with `text` atomically: write a sibling temporary file with
 * `mode`, then rename it over the target.
 *
 * @param path - File to write
 * @param text - New contents
 * @param mode - Permission bits for the new file
 * @throws {Error} When the file cannot be written; the temporary file is removed
 */
function writeAtomic(path: string, text: string, mode: number): void {
  const temporary = join(path, "..", `.${basename(path)}.archil-${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temporary, text, { mode, flag: "wx" });
    chmodSync(temporary, mode);
    renameSync(temporary, path);
  } catch (error) {
    if (existsSync(temporary)) unlinkSync(temporary);
    throw new Error(`${path} could not be written (${errorMessage(error)}).`);
  }
}

function appendGitignore(path: string): void {
  const existing = readExisting(path);
  const prefix = existing === null || existing === "" || existing.endsWith("\n") ? (existing ?? "") : `${existing}\n`;
  writeFileSync(path, `${prefix}/${INIT_ENV_FILE}\n`);
}

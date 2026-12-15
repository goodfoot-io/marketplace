/**
 * `archil-mcp init`: an interactive wizard that sets up the working directory.
 * It asks for the API key (hidden), the region and a disk: an existing disk ID,
 * or blank to create a new disk after confirming its name. It checks the key
 * by listing the region's disks, then writes `./archil-mcp.json` (`$schema`,
 * region, diskId) and `./.env.archil` (ARCHIL_API_KEY only, mode 600, written
 * atomically), and offers to add `.env.archil` to `.gitignore`. An optional
 * step, skipped by default, sets the file owner (`fileUid` and `fileGid`),
 * whether commands run as that owner (`commandUser`) and static variables for
 * every command (`env`). Existing files are updated in place, keeping their
 * other settings, and only after the changes are shown and confirmed. Finally it resolves the settings exactly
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
  DEFAULT_LIMITS,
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
  const optional = await askOptionalSettings(prompter, out, configObject, configPath);

  const changes: string[] = [];
  const envText = updatedEnvText(existingEnv, apiKey);
  if (existingEnv === null) changes.push(`create ${envPath} with ${API_KEY_ENV} (mode 600)`);
  else if (envText !== existingEnv) changes.push(`update ${envPath}: replace ${API_KEY_ENV} (mode 600)`);
  else if ((statSync(envPath).mode & 0o077) !== 0) changes.push(`update ${envPath}: set mode 600`);
  const { text: configText, changes: configChanges } = updatedConfig(configObject, region, disk.id, optional);
  if (existingConfig === null)
    changes.push(`create ${configPath} with region ${region} and diskId ${disk.id}${describeOptional(optional)}`);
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
  if (
    optional.fileOwner !== undefined &&
    ownerText(connection.fileOwner) !== ownerText(optional.fileOwner ?? undefined)
  )
    overridden.push(
      `the file owner is ${ownerText(connection.fileOwner)}, not ${ownerText(optional.fileOwner ?? undefined)}`,
    );
  if (optional.commandUser !== undefined) {
    const wrote = optional.commandUser === null ? "root" : "the file owner";
    const runs = connection.commandUser === undefined ? "root" : "the file owner";
    if (wrote !== runs) overridden.push(`commands run as ${runs}, not ${wrote}`);
  }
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

/** Optional settings chosen in the wizard; each undefined field keeps what the file has. */
export interface OptionalSettings {
  /** Owner of files written through the object API; null removes `fileUid` and `fileGid`. */
  fileOwner?: { uid: number; gid: number } | null;
  /** The complete `env` map to store; an empty map removes the key. */
  env?: Readonly<Record<string, string>>;
  /** `file-owner` runs commands as the file owner; null removes `commandUser`, so they run as root. */
  commandUser?: typeof FILE_OWNER_COMMAND_USER | null;
}

/** The `commandUser` value that runs commands as `fileUid:fileGid`. */
const FILE_OWNER_COMMAND_USER = "file-owner";

/** Typed at the file-owner prompt to remove the setting, leaving files owned by root. */
const ROOT_OWNER_ANSWER = "root";

/**
 * Show the optional settings the project file holds and, when the user wants
 * to change them, ask for the file owner and the variables for every command.
 *
 * @param prompter - Terminal prompter
 * @param out - Writes to the terminal
 * @param existing - The parsed project file, or null when there is none
 * @param configPath - The project file's path, used to validate answers as config loading would
 * @returns The chosen settings; empty when the user keeps everything
 */
async function askOptionalSettings(
  prompter: Prompter,
  out: (text: string) => void,
  existing: Record<string, unknown> | null,
  configPath: string,
): Promise<OptionalSettings> {
  const uid = existing?.fileUid;
  const gid = existing?.fileGid;
  const owner = typeof uid === "number" && typeof gid === "number" ? { uid, gid } : undefined;
  const env = existingEnv(existing);
  const names = Object.keys(env);
  out("\nOptional settings:\n");
  out(
    `  File owner: ${owner === undefined ? "not set; files written by the file tools and cp are owned by root" : ownerText(owner)}\n`,
  );
  const runsAsOwner = existing?.commandUser === FILE_OWNER_COMMAND_USER;
  out(`  Commands run as: ${runsAsOwner && owner !== undefined ? `the file owner, ${ownerText(owner)}` : "root"}\n`);
  out(`  Variables for every command: ${names.length === 0 ? "none" : names.join(", ")}\n`);
  if (!(await prompter.confirm("Change the optional settings?", false))) return {};
  const settings: OptionalSettings = {};
  const fileOwner = await askFileOwner(prompter, out, owner, uid !== undefined || gid !== undefined);
  if (fileOwner !== undefined) settings.fileOwner = fileOwner;
  const effectiveOwner = fileOwner === undefined ? owner : (fileOwner ?? undefined);
  if (effectiveOwner === undefined) {
    // Running as the file owner needs one; without it commands go back to root.
    if (runsAsOwner) settings.commandUser = null;
  } else {
    const asOwner = await prompter.confirm(
      `Run commands as ${ownerText(effectiveOwner)} too, so files they create get the same owner? Commands that install system packages or write to root-owned directories need root.`,
      runsAsOwner,
    );
    if (asOwner && !runsAsOwner) settings.commandUser = FILE_OWNER_COMMAND_USER;
    if (!asOwner && runsAsOwner) settings.commandUser = null;
  }
  const nextEnv = await askEnv(prompter, out, env, configPath);
  if (!sameEnv(env, nextEnv)) settings.env = nextEnv;
  return settings;
}

async function askFileOwner(
  prompter: Prompter,
  out: (text: string) => void,
  owner: { uid: number; gid: number } | undefined,
  anySet: boolean,
): Promise<{ uid: number; gid: number } | null | undefined> {
  const kept = owner === undefined ? ROOT_OWNER_ANSWER : ownerText(owner);
  for (;;) {
    const answer = await prompter.ask(
      `File owner as uid:gid, such as 1000:1000 ("${ROOT_OWNER_ANSWER}" clears it; Enter keeps ${kept}): `,
    );
    if (answer === "") return undefined;
    if (answer === ROOT_OWNER_ANSWER) return anySet ? null : undefined;
    const match = /^(\d{1,5}):(\d{1,5})$/u.exec(answer);
    const ids = match === null ? null : [Number(match[1]), Number(match[2])];
    if (ids?.every((id) => id <= 65_535)) {
      const [newUid = 0, newGid = 0] = ids;
      if (owner !== undefined && owner.uid === newUid && owner.gid === newGid) return undefined;
      return { uid: newUid, gid: newGid };
    }
    out(`Enter two IDs from 0 to 65535 as uid:gid, such as 1000:1000, or ${ROOT_OWNER_ANSWER}.\n`);
  }
}

async function askEnv(
  prompter: Prompter,
  out: (text: string) => void,
  current: Readonly<Record<string, string>>,
  configPath: string,
): Promise<Record<string, string>> {
  const next: Record<string, string> = { ...current };
  out("\nVariables for every command. Values are used exactly as written, with no $ expansion;\n");
  out("a command's own env replaces a variable of the same name.\n");
  for (const [name, value] of Object.entries(next)) out(`  ${name}=${JSON.stringify(value)}\n`);
  for (;;) {
    const answer = await prompter.ask("Variable (NAME=value sets it, -NAME removes it, Enter when done): ");
    if (answer === "") return next;
    if (answer.startsWith("-")) {
      const name = answer.slice(1).trim();
      if (Object.hasOwn(next, name)) {
        delete next[name];
        out(`Removed ${name}.\n`);
      } else out(`${name} is not set.\n`);
      continue;
    }
    const equals = answer.indexOf("=");
    if (equals <= 0) {
      out("Write NAME=value, such as NODE_ENV=production.\n");
      continue;
    }
    // Spaces around the name and the value are dropped, as the prompt's documentation says.
    const name = answer.slice(0, equals).trim();
    const value = answer.slice(equals + 1).trim();
    const problem = envProblem(next, name, value, configPath);
    if (problem !== null) {
      out(`${problem}\n`);
      continue;
    }
    next[name] = value;
  }
}

/**
 * Why a variable cannot be added: checked by the config-file parser itself, so
 * init refuses exactly what loading the file would, then against the
 * per-command limits for the whole map.
 *
 * @param current - Variables chosen so far
 * @param name - Variable name
 * @param value - Variable value
 * @param configPath - The project file's path, named in the parser's messages
 * @returns The reason, or null when the variable is acceptable
 * @throws {Error} When the parser fails for a reason other than a configuration error
 */
function envProblem(
  current: Readonly<Record<string, string>>,
  name: string,
  value: string,
  configPath: string,
): string | null {
  try {
    parseConfigFile(JSON.stringify({ env: { [name]: value } }), configPath, "project");
  } catch (error) {
    if (error instanceof ConfigError) return sanitize(error.message);
    throw error;
  }
  const entries = Object.entries({ ...current, [name]: value });
  if (entries.length > DEFAULT_LIMITS.envEntries) return `env allows at most ${DEFAULT_LIMITS.envEntries} variables.`;
  const bytes = entries.reduce((total, [key, item]) => total + Buffer.byteLength(key) + Buffer.byteLength(item), 0);
  if (bytes > DEFAULT_LIMITS.envBytes)
    return `env would hold ${bytes} UTF-8 bytes of names and values; the limit is ${DEFAULT_LIMITS.envBytes}.`;
  return null;
}

function existingEnv(existing: Record<string, unknown> | null): Record<string, string> {
  const env = existing?.env;
  if (typeof env !== "object" || env === null || Array.isArray(env)) return {};
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

function sameEnv(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const names = Object.keys(a);
  return names.length === Object.keys(b).length && names.every((name) => Object.hasOwn(b, name) && a[name] === b[name]);
}

function ownerText(owner: { uid: number; gid: number } | undefined): string {
  return owner === undefined ? ROOT_OWNER_ANSWER : `${owner.uid}:${owner.gid}`;
}

/**
 * The optional settings a new config file is created with, for the change list.
 *
 * @param optional - The chosen optional settings
 * @returns Text to append to the create line, empty when there are none
 */
function describeOptional(optional: OptionalSettings): string {
  const parts: string[] = [];
  if (optional.fileOwner) parts.push(`fileUid ${optional.fileOwner.uid}, fileGid ${optional.fileOwner.gid}`);
  if (optional.commandUser) parts.push(`commandUser ${optional.commandUser}`);
  const names = Object.keys(optional.env ?? {});
  if (names.length > 0) parts.push(`env ${names.join(", ")}`);
  return parts.length === 0 ? "" : `, ${parts.join(", ")}`;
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
 * The config file text with `$schema`, region and diskId set, and the optional
 * settings applied, other keys kept in order.
 *
 * @param existing - Parsed current file, or null for a new file
 * @param region - Region to store
 * @param diskId - Disk ID to store
 * @param optional - File owner and `env` to store; an undefined field keeps the file's value
 * @returns The new text and a description of each changed key
 */
export function updatedConfig(
  existing: Record<string, unknown> | null,
  region: string,
  diskId: string,
  optional: OptionalSettings = {},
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
  if (optional.fileOwner === null) {
    for (const key of ["fileUid", "fileGid"] as const) {
      if (next[key] === undefined) continue;
      delete next[key];
      changes.push(`remove ${key}`);
    }
  } else if (optional.fileOwner !== undefined) {
    for (const [key, value] of [
      ["fileUid", optional.fileOwner.uid],
      ["fileGid", optional.fileOwner.gid],
    ] as const) {
      const previous = next[key];
      if (previous === value) continue;
      if (existing !== null)
        changes.push(previous === undefined ? `set ${key} ${value}` : `${key} ${String(previous)} -> ${value}`);
      next[key] = value;
    }
  }
  if (optional.commandUser === null && next.commandUser !== undefined) {
    delete next.commandUser;
    changes.push("remove commandUser");
  } else if (
    optional.commandUser !== undefined &&
    optional.commandUser !== null &&
    next.commandUser !== optional.commandUser
  ) {
    changes.push(
      next.commandUser === undefined
        ? `set commandUser ${optional.commandUser}`
        : `commandUser ${String(next.commandUser)} -> ${optional.commandUser}`,
    );
    next.commandUser = optional.commandUser;
  }
  if (optional.env !== undefined) {
    const previous = existingEnv(next);
    for (const name of Object.keys(optional.env))
      if (!Object.hasOwn(previous, name)) changes.push(`set env.${name}`);
      else if (previous[name] !== optional.env[name]) changes.push(`change env.${name}`);
    for (const name of Object.keys(previous))
      if (!Object.hasOwn(optional.env, name)) changes.push(`remove env.${name}`);
    if (Object.keys(optional.env).length === 0) delete next.env;
    else next.env = { ...optional.env };
  }
  if (existing === null) changes.length = 0;
  const { $schema, ...rest } = next;
  const ordered: Record<string, unknown> =
    existing === null ? { $schema, region, diskId, ...withoutKeys(rest, ["region", "diskId"]) } : next;
  return { text: `${JSON.stringify(ordered, null, 2)}\n`, changes };
}

function withoutKeys(object: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(object).filter(([key]) => !keys.includes(key)));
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

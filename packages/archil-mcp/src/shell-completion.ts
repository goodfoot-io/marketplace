/**
 * Tab completion for the interactive `archil-mcp shell`. Completion never
 * starts an execution environment: it reads the disk through the object
 * listing API only. The first word of a command completes from the shell's
 * built-ins, a fixed list of common commands and the names found in the
 * command directories on the disk; later words complete file and directory
 * names relative to the shell's working directory, and `cd` completes
 * directories only. A lookup that fails or takes longer than its time limit
 * offers nothing rather than printing an error mid-line, and each listing is
 * reused for a few seconds.
 *
 * @summary Readline tab completion for the archil-mcp shell from cached, time-limited disk listings
 */

import { posix } from "node:path";
import { type ListPage, OperationBudget } from "./object-client.js";

/** The part of the object client completion reads. */
export interface CompletionLister {
  list(options: {
    prefix: string;
    delimiter: boolean;
    continuationToken?: string | null;
    maxKeys?: number;
    budget?: OperationBudget;
  }): Promise<ListPage>;
}

/**
 * Commands most base images provide. The image itself cannot be listed without
 * starting an environment, so these are offered as likely names, not checked.
 */
export const COMMON_COMMANDS: readonly string[] = Object.freeze([
  "awk",
  "base64",
  "basename",
  "bash",
  "cargo",
  "cat",
  "chmod",
  "chown",
  "cmp",
  "cp",
  "curl",
  "cut",
  "date",
  "df",
  "diff",
  "dirname",
  "du",
  "echo",
  "env",
  "false",
  "file",
  "find",
  "git",
  "grep",
  "gunzip",
  "gzip",
  "head",
  "hostname",
  "id",
  "jq",
  "kill",
  "less",
  "ln",
  "ls",
  "make",
  "md5sum",
  "mkdir",
  "mktemp",
  "mv",
  "node",
  "npm",
  "npx",
  "pip",
  "pip3",
  "printf",
  "ps",
  "python",
  "python3",
  "readlink",
  "realpath",
  "rm",
  "rmdir",
  "sed",
  "sh",
  "sha256sum",
  "sleep",
  "sort",
  "stat",
  "tail",
  "tar",
  "tee",
  "test",
  "touch",
  "tr",
  "true",
  "uname",
  "uniq",
  "unzip",
  "uv",
  "wc",
  "wget",
  "which",
  "whoami",
  "xargs",
  "zip",
]);

export interface CompleterOptions {
  lister: CompletionLister;
  /** Guest mount of the disk; paths outside it complete to nothing. */
  mountRoot: string;
  /** The shell's built-in command names. */
  builtins: readonly string[];
  /** Guest directories, under the mount root, whose entries complete as command names. */
  commandDirs: readonly string[];
  /** Longest time one completion may spend listing, in milliseconds. */
  timeoutMs?: number;
  /** How long a listing is reused, in milliseconds. */
  cacheMs?: number;
  /** Clock, replaceable in tests. */
  now?: () => number;
}

/** The word under the cursor and where it sits in its command. */
export interface CompletionWord {
  /** The word as typed, quotes and escapes included; completions replace it. */
  raw: string;
  /** The word with quotes and escapes removed. */
  value: string;
  /** The quote still open at the cursor, if any. */
  quote: "'" | '"' | null;
  /** True for the command-name position of a simple command. */
  commandPosition: boolean;
  /** The command name of the current simple command, when the cursor is past it. */
  command: string | null;
}

/** An entry of one directory listing. */
interface Entry {
  name: string;
  directory: boolean;
}

interface CachedListing {
  at: number;
  entries: Entry[];
  /** False when paging stopped early, so the listing cannot answer longer prefixes. */
  complete: boolean;
}

const DEFAULT_TIMEOUT_MS = 300;
const DEFAULT_CACHE_MS = 5000;
const MAX_PAGES = 5;
const MAX_CACHE_ENTRIES = 200;
const SPECIAL_IN_WORD = /[\s'"\\$`;&|<>()!*?[\]{}#~=]/u;

/**
 * Find the word being completed in `line`, the text up to the cursor. Returns
 * null when the word cannot be completed safely: it holds an expansion
 * (`$`, a backtick) or follows a here-document or other syntax completion
 * cannot interpret.
 *
 * @param line - Input text from the start of the line up to the cursor
 * @returns The word under the cursor and its position, or null for no completion
 */
export function currentWord(line: string): CompletionWord | null {
  let words: string[] = [];
  let raw = "";
  let value = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  let expands = false;
  let afterRedirect = false;
  let wordIsRedirectTarget = false;
  const endWord = (): void => {
    if (inWord && !wordIsRedirectTarget) words.push(value);
    raw = "";
    value = "";
    inWord = false;
    expands = false;
    wordIsRedirectTarget = false;
  };
  for (let index = 0; index < line.length; index++) {
    const char = line[index] ?? "";
    if (quote === "'") {
      raw += char;
      if (char === "'") quote = null;
      else value += char;
      continue;
    }
    if (quote === '"') {
      raw += char;
      if (char === '"') quote = null;
      else if (char === "\\" && index + 1 < line.length && '$`"\\'.includes(line[index + 1] ?? "")) {
        raw += line[index + 1];
        value += line[index + 1];
        index++;
      } else {
        if (char === "$" || char === "`") expands = true;
        value += char;
      }
      continue;
    }
    if (char === " " || char === "\t") {
      endWord();
      continue;
    }
    if (";&|()".includes(char)) {
      endWord();
      words = [];
      afterRedirect = false;
      continue;
    }
    if (char === "<" || char === ">") {
      endWord();
      afterRedirect = true;
      continue;
    }
    if (!inWord) {
      inWord = true;
      wordIsRedirectTarget = afterRedirect;
      afterRedirect = false;
    }
    if (char === "'" || char === '"') {
      quote = char;
      raw += char;
    } else if (char === "\\") {
      // A trailing backslash escapes whatever is typed next; nothing to complete yet.
      if (index + 1 >= line.length) return null;
      raw += char + (line[index + 1] ?? "");
      value += line[index + 1];
      index++;
    } else {
      if (char === "$" || char === "`") expands = true;
      raw += char;
      value += char;
    }
  }
  if (!inWord) {
    wordIsRedirectTarget = afterRedirect;
  }
  if (expands) return null;
  // Assignment words before the command name are not completed.
  if (words.length === 0 && !wordIsRedirectTarget && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(value)) return null;
  const commandPosition = words.length === 0 && !wordIsRedirectTarget;
  return { raw, value, quote, commandPosition, command: commandPosition ? null : (words[0] ?? null) };
}

/**
 * Extend the typed word with the rest of a candidate, quoted in the context
 * the cursor is in: inside an open single or double quote, or with backslash
 * escapes otherwise. Readline inserts only what follows the typed word, so a
 * candidate must begin with the word exactly as typed.
 *
 * @param word - The word under the cursor
 * @param text - The completed word without quoting; it begins with `word.value`
 * @param final - True to close an open quote, because nothing more follows the word
 * @returns The candidate as it should appear on the line
 */
export function extendWord(word: CompletionWord, text: string, final: boolean): string {
  const rest = text.slice(word.value.length);
  if (word.quote === "'") return `${word.raw}${rest.replace(/'/gu, "'\\''")}${final ? "'" : ""}`;
  if (word.quote === '"') return `${word.raw}${rest.replace(/["\\$`]/gu, "\\$&")}${final ? '"' : ""}`;
  let quoted = "";
  for (const char of rest) quoted += SPECIAL_IN_WORD.test(char) ? `\\${char}` : char;
  return `${word.raw}${quoted}`;
}

export class ShellCompleter {
  private readonly cache = new Map<string, CachedListing>();
  private readonly timeoutMs: number;
  private readonly cacheMs: number;
  private readonly now: () => number;

  constructor(private readonly options: CompleterOptions) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.cacheMs = options.cacheMs ?? DEFAULT_CACHE_MS;
    this.now = options.now ?? Date.now;
  }

  /**
   * Complete the word before the cursor. Never rejects: any failure, and any
   * lookup past the time limit, completes to nothing.
   *
   * @param line - Input text from the start of the line up to the cursor
   * @param cwd - The shell's working directory, an absolute guest path
   * @returns Readline's pair: the replacement candidates and the text they replace
   */
  async complete(line: string, cwd: string): Promise<[string[], string]> {
    const word = currentWord(line);
    if (word === null) return [[], ""];
    const budget = new OperationBudget(this.timeoutMs, this.now);
    try {
      const candidates =
        word.commandPosition && !word.value.includes("/")
          ? await this.commands(word.value, budget)
          : await this.paths(word.value, cwd, word.command === "cd", budget);
      const unique = candidates.length === 1;
      const lines = candidates.map(({ text, directory }) => {
        const extended = extendWord(word, text, unique && !directory);
        return unique && !directory ? `${extended} ` : extended;
      });
      return [lines, word.raw];
    } catch {
      return [[], word.raw];
    }
  }

  /**
   * Adapt the completer to readline's callback form, reading the working directory at each call.
   *
   * @param cwd - Returns the shell's current working directory
   * @returns A readline `completer` function
   */
  readlineCompleter(
    cwd: () => string,
  ): (line: string, callback: (error: null, result: [string[], string]) => void) => void {
    return (line, callback) => {
      void this.complete(line, cwd()).then((result) => callback(null, result));
    };
  }

  private async commands(prefix: string, budget: OperationBudget): Promise<{ text: string; directory: boolean }[]> {
    const names = new Set<string>();
    for (const name of [...this.options.builtins, ...COMMON_COMMANDS]) if (name.startsWith(prefix)) names.add(name);
    const listings = await Promise.allSettled(
      this.options.commandDirs.map((dir) => {
        const key = this.keyFor(dir);
        return key === null ? Promise.resolve([]) : this.listDirectory(key === "" ? "" : `${key}/`, prefix, budget);
      }),
    );
    for (const listing of listings)
      if (listing.status === "fulfilled")
        for (const entry of listing.value) if (!entry.directory && visible(entry.name, prefix)) names.add(entry.name);
    return [...names].sort().map((text) => ({ text, directory: false }));
  }

  private async paths(
    value: string,
    cwd: string,
    directoriesOnly: boolean,
    budget: OperationBudget,
  ): Promise<{ text: string; directory: boolean }[]> {
    if (value.startsWith("~")) return [];
    const slash = value.lastIndexOf("/");
    const typedDir = slash === -1 ? "" : value.slice(0, slash + 1);
    const base = slash === -1 ? value : value.slice(slash + 1);
    const key = this.keyFor(posix.resolve(cwd, typedDir === "" ? "." : typedDir));
    if (key === null) return [];
    const entries = await this.listDirectory(key === "" ? "" : `${key}/`, base, budget);
    return entries
      .filter((entry) => (!directoriesOnly || entry.directory) && visible(entry.name, base))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((entry) => ({ text: `${typedDir}${entry.name}${entry.directory ? "/" : ""}`, directory: entry.directory }));
  }

  /**
   * The object key of a guest path, or null when the path is outside the disk.
   *
   * @param guestPath - Absolute, normalized guest path
   * @returns Key without leading or trailing slash; "" for the mount root
   */
  private keyFor(guestPath: string): string | null {
    const root = this.options.mountRoot;
    if (guestPath === root) return "";
    if (!guestPath.startsWith(`${root}/`)) return null;
    return guestPath.slice(root.length + 1).replace(/\/+$/u, "");
  }

  /**
   * List the entries of one directory whose names start with `base`, from cache when fresh.
   *
   * @param dirKey - Directory key with a trailing slash, or "" for the disk root
   * @param base - Name prefix to match
   * @param budget - Time left for this completion
   * @returns Matching entries
   */
  private async listDirectory(dirKey: string, base: string, budget: OperationBudget): Promise<Entry[]> {
    const at = this.now();
    for (const [cachedPrefix, cached] of this.cache) {
      if (at - cached.at > this.cacheMs) {
        this.cache.delete(cachedPrefix);
        continue;
      }
      if (!cachedPrefix.startsWith(dirKey)) continue;
      const cachedBase = cachedPrefix.slice(dirKey.length);
      if (cachedBase.includes("/")) continue;
      if (cachedPrefix === dirKey + base || (cached.complete && base.startsWith(cachedBase)))
        return cached.entries.filter((entry) => entry.name.startsWith(base));
    }
    const entries: Entry[] = [];
    let token: string | null = null;
    let complete = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      if (budget.exhausted) throw new Error("completion timed out");
      const listing: ListPage = await this.options.lister.list({
        prefix: dirKey + base,
        delimiter: true,
        continuationToken: token,
        budget,
      });
      for (const prefix of listing.commonPrefixes) {
        const name = prefix.slice(dirKey.length).replace(/\/$/u, "");
        if (name !== "") entries.push({ name, directory: true });
      }
      for (const object of listing.objects) {
        const name = object.key.slice(dirKey.length);
        if (name !== "" && !name.includes("/")) entries.push({ name, directory: false });
      }
      token = listing.nextContinuationToken;
      if (!listing.isTruncated || token === null) {
        complete = true;
        break;
      }
    }
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(dirKey + base, { at, entries, complete });
    return entries;
  }
}

/**
 * Hide dot entries unless the typed prefix starts with a dot, as Bash does.
 *
 * @param name - Entry name
 * @param prefix - The prefix the user typed
 * @returns True when the entry should be offered
 */
function visible(name: string, prefix: string): boolean {
  return !name.startsWith(".") || prefix.startsWith(".");
}

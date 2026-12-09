/**
 * Line prompts on a terminal for `archil-mcp init`: plain questions, hidden
 * input for secrets, numbered choices and yes/no confirmations. One readline
 * interface serves every prompt, so lines typed ahead are queued rather than
 * lost. Hidden input mutes readline's echo by routing its output through a
 * switchable sink; the typed text is never written anywhere.
 *
 * @summary Terminal prompts with hidden input, numbered menus and confirmations for the init wizard
 */

import { createInterface, type Interface } from "node:readline";
import { Writable } from "node:stream";

/** The user pressed Ctrl-C at a prompt or while the wizard was waiting. */
export class PromptInterrupted extends Error {
  constructor() {
    super("interrupted");
    this.name = "PromptInterrupted";
  }
}

/** Input ended (Ctrl-D or a closed stream) before an answer was given. */
export class PromptEnded extends Error {
  constructor() {
    super("input ended before setup was complete");
    this.name = "PromptEnded";
  }
}

/** The terminal streams a prompter reads from and writes to. */
export interface PromptStreams {
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream & { columns?: number };
}

type Waiter = { resolve: (line: string) => void; reject: (error: Error) => void };

/** Asks questions on a terminal; create one per session and `close` it at the end. */
export class Prompter {
  private readonly rl: Interface;
  private readonly lines: string[] = [];
  private waiter: Waiter | null = null;
  private failure: Error | null = null;
  private muted = false;
  private rejectInterrupt: (error: Error) => void = () => undefined;
  /** Rejects with PromptInterrupted on Ctrl-C, or PromptEnded when input ends; never resolves. */
  readonly stopped: Promise<never>;

  constructor(private readonly streams: PromptStreams) {
    const output = streams.stdout;
    const sink = new Writable({
      write: (chunk: Buffer | string, _encoding, callback) => {
        if (!this.muted) output.write(chunk);
        callback();
      },
    });
    Object.defineProperty(sink, "columns", { get: () => output.columns ?? 80 });
    this.stopped = new Promise<never>((_resolve, reject) => {
      this.rejectInterrupt = reject;
    });
    // Callers race work against `stopped`; an unobserved rejection must not crash the process.
    this.stopped.catch(() => undefined);
    this.rl = createInterface({ input: streams.stdin, output: sink, terminal: true, historySize: 0 });
    this.rl.on("line", (line) => {
      const waiter = this.waiter;
      if (waiter === null) {
        this.lines.push(line);
        return;
      }
      this.waiter = null;
      waiter.resolve(line);
    });
    this.rl.on("SIGINT", () => this.fail(new PromptInterrupted()));
    this.rl.on("close", () => this.fail(new PromptEnded()));
  }

  /**
   * Ask a question and return the trimmed answer, or `fallback` for an empty one.
   *
   * @param question - Prompt text, written before the cursor
   * @param fallback - Answer used when the user just presses Enter
   * @returns The trimmed answer, or `fallback` when the answer is empty
   */
  async ask(question: string, fallback = ""): Promise<string> {
    if (this.failure !== null) throw this.failure;
    this.rl.setPrompt(question);
    this.rl.prompt();
    const answer = (await this.next()).trim();
    return answer === "" ? fallback : answer;
  }

  /**
   * Ask for a secret without echoing it. The answer is not trimmed of inner
   * text, only of surrounding whitespace.
   *
   * @param question - Prompt text, written before the hidden input
   * @returns The trimmed answer
   */
  async secret(question: string): Promise<string> {
    if (this.failure !== null) throw this.failure;
    this.streams.stdout.write(question);
    this.rl.setPrompt("");
    this.muted = true;
    this.rl.resume();
    try {
      return (await this.next()).trim();
    } finally {
      this.muted = false;
      this.streams.stdout.write("\n");
    }
  }

  /**
   * Show numbered options and return the index of the one chosen.
   *
   * @param question - Heading printed above the options
   * @param options - Option labels, shown numbered from 1
   * @param defaultIndex - Zero-based option chosen when the user presses Enter
   * @returns Zero-based index of the chosen option
   */
  async choose(question: string, options: readonly string[], defaultIndex = 0): Promise<number> {
    this.streams.stdout.write(`${question}\n`);
    for (const [index, option] of options.entries()) this.streams.stdout.write(`  ${index + 1}) ${option}\n`);
    for (;;) {
      const answer = await this.ask(`Choose 1-${options.length} [${defaultIndex + 1}]: `, String(defaultIndex + 1));
      const picked = /^\d+$/u.test(answer) ? Number(answer) : Number.NaN;
      if (Number.isInteger(picked) && picked >= 1 && picked <= options.length) return picked - 1;
      this.streams.stdout.write(`Enter a number from 1 to ${options.length}.\n`);
    }
  }

  /**
   * Ask a yes/no question.
   *
   * @param question - Question text; ` [Y/n] ` or ` [y/N] ` is appended
   * @param fallback - Answer used when the user just presses Enter
   * @returns True for yes
   */
  async confirm(question: string, fallback: boolean): Promise<boolean> {
    for (;;) {
      const answer = (await this.ask(`${question} ${fallback ? "[Y/n]" : "[y/N]"} `)).toLowerCase();
      if (answer === "") return fallback;
      if (answer === "y" || answer === "yes") return true;
      if (answer === "n" || answer === "no") return false;
      this.streams.stdout.write("Answer y or n.\n");
    }
  }

  /**
   * Run `work`, giving up as soon as the user presses Ctrl-C or input ends.
   *
   * @param work - Promise for the operation to wait on
   * @returns What `work` resolves with
   * @throws {PromptInterrupted} When the user presses Ctrl-C first
   */
  race<T>(work: Promise<T>): Promise<T> {
    return Promise.race([work, this.stopped]);
  }

  /** Stop reading the terminal. */
  close(): void {
    this.rl.removeAllListeners("close");
    this.rl.close();
  }

  private next(): Promise<string> {
    if (this.failure !== null) return Promise.reject(this.failure);
    const queued = this.lines.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise<string>((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  private fail(error: Error): void {
    this.failure ??= error;
    this.rejectInterrupt(this.failure);
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.reject(this.failure);
  }
}

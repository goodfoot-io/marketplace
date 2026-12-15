/**
 * Opt-in aggregate timing and counting for cache work, enabled by `GOODFOOT_VITEST_PROFILE`.
 *
 * Profiles hold only span timings, counters and numeric samples: never environment
 * values, file paths or file contents. The variable is read once per run, so a
 * process that clears it later still writes the run's profile, and the
 * `GOODFOOT_VITEST_` prefix keeps it out of result keys.
 *
 * @summary Collect opt-in aggregate cache timings and counts without affecting result keys.
 */
import fs from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

/** Absolute output file and optional fingerprint CPU profile directory, captured once per run. */
export type ProfileSettings = { output: string; cpuDirectory: string | null };
/** Whether a span runs alone on its path (`serial`) or overlaps sibling spans (`concurrent`). */
export type SpanMode = 'serial' | 'concurrent';
type Span = { count: number; totalMs: number; maxMs: number; mode: SpanMode };
/** Summary of a numeric sample: count, sum and order statistics. */
export type SampleSummary = { count: number; sum: number; min: number; p50: number; p90: number; max: number };
/** Plain aggregate profile data; safe to serialize and to send between threads. */
export type ProfileSnapshot = {
  spans: Record<string, Span>;
  counters: Record<string, number>;
  samples: Record<string, SampleSummary>;
  marks: Record<string, number>;
};

const maximumSamples = 200_000;

/** Profile output variable: an absolute file path that receives one JSON line per run. */
export const PROFILE_VARIABLE = 'GOODFOOT_VITEST_PROFILE';
/** Optional absolute directory for per-pass fingerprint CPU profiles; requires `GOODFOOT_VITEST_PROFILE`. */
export const PROFILE_CPU_VARIABLE = 'GOODFOOT_VITEST_PROFILE_CPU';

/**
 * Read the profile settings once. Profiling is diagnostic, so an invalid value disables it with a warning rather than failing the run.
 *
 * @param environment - Environment to read; defaults to the process environment.
 * @returns Captured settings, or null when profiling is off or misconfigured.
 */
export function profileSettings(environment: NodeJS.ProcessEnv = process.env): ProfileSettings | null {
  const output = environment[PROFILE_VARIABLE];
  if (output === undefined || output === '') return null;
  if (!path.isAbsolute(output)) {
    console.warn(`vitest cache: ${PROFILE_VARIABLE} must be an absolute file path; profiling is off`);
    return null;
  }
  const cpu = environment[PROFILE_CPU_VARIABLE];
  if (cpu !== undefined && cpu !== '' && !path.isAbsolute(cpu)) {
    console.warn(`vitest cache: ${PROFILE_CPU_VARIABLE} must be an absolute directory; CPU profiles are off`);
    return { output, cpuDirectory: null };
  }
  return { output, cpuDirectory: cpu ? cpu : null };
}

function summarize(values: number[]): SampleSummary {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (fraction: number) => sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] ?? 0;
  return {
    count: sorted.length,
    sum: round(sorted.reduce((total, value) => total + value, 0)),
    min: round(sorted[0] ?? 0),
    p50: round(at(0.5)),
    p90: round(at(0.9)),
    max: round(sorted.at(-1) ?? 0)
  };
}

function round(value: number) {
  return Math.round(value * 1000) / 1000;
}

/** Aggregate spans, counters, samples and first-occurrence marks for one thread. */
export class Profile {
  private readonly spans = new Map<string, Span>();
  private readonly counters = new Map<string, number>();
  private readonly samples = new Map<string, number[]>();
  private readonly marks = new Map<string, number>();

  /**
   * Time an asynchronous operation as an inclusive span.
   * @param name - Stable span name.
   * @param operation - Work to time.
   * @param mode - Whether sibling spans may overlap this one.
   * @returns The operation's result.
   */
  async span<T>(name: string, operation: () => Promise<T>, mode: SpanMode = 'serial'): Promise<T> {
    const started = performance.now();
    try {
      return await operation();
    } finally {
      this.record(name, performance.now() - started, mode);
    }
  }

  /**
   * Time a synchronous operation as an inclusive span.
   * @param name - Stable span name.
   * @param operation - Work to time.
   * @returns The operation's result.
   */
  spanSync<T>(name: string, operation: () => T): T {
    const started = performance.now();
    try {
      return operation();
    } finally {
      this.record(name, performance.now() - started, 'serial');
    }
  }

  /**
   * Add an already measured duration.
   * @param name - Stable span name.
   * @param milliseconds - Measured duration.
   * @param mode - Whether sibling spans may overlap this one.
   */
  record(name: string, milliseconds: number, mode: SpanMode = 'serial'): void {
    const span = this.spans.get(name);
    if (span) {
      span.count++;
      span.totalMs += milliseconds;
      span.maxMs = Math.max(span.maxMs, milliseconds);
      if (mode === 'concurrent') span.mode = 'concurrent';
    } else this.spans.set(name, { count: 1, totalMs: milliseconds, maxMs: milliseconds, mode });
  }

  /**
   * Increase a counter.
   * @param name - Stable counter name.
   * @param amount - Increment.
   */
  add(name: string, amount = 1): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + amount);
  }

  /**
   * Record one numeric sample for an order-statistic summary.
   * @param name - Stable sample name.
   * @param value - Measured quantity, such as a duration in milliseconds or a member count.
   */
  sample(name: string, value: number): void {
    let values = this.samples.get(name);
    if (!values) {
      values = [];
      this.samples.set(name, values);
    }
    if (values.length < maximumSamples) values.push(value);
    else this.add(`${name}.dropped`);
  }

  /**
   * Record the first time a named point is reached, in milliseconds since this thread started.
   * @param name - Stable mark name.
   */
  mark(name: string): void {
    if (!this.marks.has(name)) this.marks.set(name, performance.now());
  }

  /**
   * Record a named point measured earlier, in milliseconds since this thread started.
   * @param name - Stable mark name.
   * @param value - Earlier `performance.now()` reading.
   */
  markAt(name: string, value: number): void {
    if (!this.marks.has(name)) this.marks.set(name, value);
  }

  /**
   * Plain aggregate data.
   * @returns Serializable profile data.
   */
  snapshot(): ProfileSnapshot {
    const result: ProfileSnapshot = { spans: {}, counters: {}, samples: {}, marks: {} };
    for (const [name, span] of this.spans)
      result.spans[name] = { ...span, totalMs: round(span.totalMs), maxMs: round(span.maxMs) };
    for (const [name, value] of this.counters) result.counters[name] = value;
    for (const [name, values] of this.samples) result.samples[name] = summarize(values);
    for (const [name, value] of this.marks) result.marks[name] = round(value);
    return result;
  }
}

// The profile that instrumented modules report to; the host sets it once per run.
let active: Profile | null = null;

/**
 * Select the profile that instrumented code on this thread reports to.
 * @param profile - Active profile, or null to disable.
 */
export function setActiveProfile(profile: Profile | null): void {
  active = profile;
}

/**
 * The profile instrumented code on this thread reports to, if any.
 * @returns Active profile or null.
 */
export function activeProfile(): Profile | null {
  return active;
}

/**
 * Time an asynchronous operation when profiling is active; otherwise just run it.
 * @param name - Stable span name.
 * @param operation - Work to time.
 * @param mode - Whether sibling spans may overlap this one.
 * @returns The operation's result.
 */
export function profileSpan<T>(name: string, operation: () => Promise<T>, mode: SpanMode = 'serial'): Promise<T> {
  return active ? active.span(name, operation, mode) : operation();
}

/**
 * Time a synchronous operation when profiling is active; otherwise just run it.
 * @param name - Stable span name.
 * @param operation - Work to time.
 * @returns The operation's result.
 */
export function profileSpanSync<T>(name: string, operation: () => T): T {
  return active ? active.spanSync(name, operation) : operation();
}

/**
 * Increase a counter when profiling is active.
 * @param name - Stable counter name.
 * @param amount - Increment.
 */
export function profileCount(name: string, amount = 1): void {
  active?.add(name, amount);
}

/**
 * Record a numeric sample when profiling is active.
 * @param name - Stable sample name.
 * @param value - Measured quantity, such as a duration in milliseconds or a member count.
 */
export function profileSample(name: string, value: number): void {
  active?.sample(name, value);
}

/**
 * Record how many selected paths share each parent directory, as a per-parent sample. Paths are grouped, never stored.
 * @param name - Stable sample name.
 * @param paths - Selected paths.
 */
export function profileParentDensity(name: string, paths: Iterable<string>): void {
  if (!active) return;
  const parents = new Map<string, number>();
  for (const file of paths) {
    const parent = path.dirname(file);
    parents.set(parent, (parents.get(parent) ?? 0) + 1);
  }
  for (const count of parents.values()) active.sample(name, count);
  active.add(`${name}.parents`, parents.size);
}

/** The host's per-run profile: process CPU, memory and event-loop delay plus aggregate spans. */
export class RunProfile extends Profile {
  readonly settings: ProfileSettings;
  private readonly delay: ReturnType<typeof monitorEventLoopDelay>;
  private readonly cpuAtStart = process.cpuUsage();
  private readonly threadCpuAtStart = process.threadCpuUsage();
  private flushed = false;

  /**
   * Start a run profile with the captured settings.
   * @param settings - Output file and optional CPU profile directory.
   */
  constructor(settings: ProfileSettings) {
    super();
    this.settings = settings;
    this.delay = monitorEventLoopDelay({ resolution: 10 });
    this.delay.enable();
    this.mark('profileStart');
  }

  /**
   * Append this run's aggregate profile as one JSON line. Runs at most once.
   * @param outcome - Numeric run outcome, such as reused and executed file counts.
   */
  flush(outcome: Record<string, number | null>): void {
    if (this.flushed) return;
    this.flushed = true;
    this.delay.disable();
    const cpu = process.cpuUsage();
    const thread = process.threadCpuUsage();
    const usage = process.resourceUsage();
    const line = {
      schema: 1,
      // The process ID lets a caller pick its own run when nested runs share the output file.
      pid: process.pid,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      recordedAt: new Date().toISOString(),
      outcome,
      resources: {
        processCpuMs: round((cpu.user + cpu.system) / 1000),
        processCpuSinceProfileStartMs: round(
          (cpu.user + cpu.system - this.cpuAtStart.user - this.cpuAtStart.system) / 1000
        ),
        mainThreadCpuSinceProfileStartMs: round(
          (thread.user + thread.system - this.threadCpuAtStart.user - this.threadCpuAtStart.system) / 1000
        ),
        peakRssKb: usage.maxRSS,
        eventLoopDelayMs: {
          p50: round(this.delay.percentile(50) / 1e6),
          p99: round(this.delay.percentile(99) / 1e6),
          max: round(this.delay.max / 1e6)
        }
      },
      ...this.snapshot()
    };
    fs.appendFileSync(this.settings.output, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  }
}

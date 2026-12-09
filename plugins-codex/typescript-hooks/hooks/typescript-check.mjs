#!/usr/bin/env -S node --enable-source-maps
// node_modules/@goodfoot/agent-hooks/dist/core/logger.js
import { closeSync, existsSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname } from "node:path";
var LOG_LEVELS = ["debug", "info", "warn", "error"];
var Logger = class {
  /**
   * Registered event handlers by log level.
   */
  handlers = /* @__PURE__ */ new Map();
  /**
   * File descriptor for log file output.
   * Lazily initialized on first write.
   */
  logFileFd = null;
  /**
   * Path to the log file, if configured.
   */
  logFilePath = null;
  /**
   * Whether file initialization has been attempted.
   */
  fileInitialized = false;
  /**
   * Current hook context for enriching log events.
   */
  currentHookType;
  /**
   * Current hook input for enriching log events.
   */
  currentInput;
  /**
   * Creates a new Logger instance.
   *
   * Typically you should use the exported `logger` singleton rather than
   * creating new instances.
   * @param config - Optional configuration
   * @example
   * ```typescript
   * // Use singleton (recommended)
   * import { logger } from '@goodfoot/agent-hooks';
   *
   * // Or create custom instance
   * const customLogger = new Logger({ logFilePath: '/var/log/hooks.log' });
   * ```
   */
  constructor(config = {}) {
    for (const level of LOG_LEVELS) {
      this.handlers.set(level, /* @__PURE__ */ new Set());
    }
    this.logFilePath = config.logFilePath ?? (config.logEnvVar ? process.env[config.logEnvVar] : void 0) ?? null;
  }
  /**
   * Logs a debug message.
   *
   * Use for detailed debugging information that is typically only useful
   * during development or troubleshooting.
   * @param message - The debug message
   * @param context - Optional additional context
   * @example
   * ```typescript
   * logger.debug('Processing tool input', { toolName: 'Bash', inputSize: 256 });
   * ```
   */
  debug(message, context) {
    this.emit("debug", message, context);
  }
  /**
   * Logs an info message.
   *
   * Use for general operational events like hook invocations, successful
   * completions, or state changes.
   * @param message - The info message
   * @param context - Optional additional context
   * @example
   * ```typescript
   * logger.info('Session started', { source: 'startup', sessionId: 'abc123' });
   * ```
   */
  info(message, context) {
    this.emit("info", message, context);
  }
  /**
   * Logs a warning message.
   *
   * Use for conditions that may indicate issues but don't prevent
   * operation, such as deprecated patterns or performance concerns.
   * @param message - The warning message
   * @param context - Optional additional context
   * @example
   * ```typescript
   * logger.warn('Deprecated hook pattern detected', { pattern: 'legacyMatcher' });
   * ```
   */
  warn(message, context) {
    this.emit("warn", message, context);
  }
  /**
   * Logs an error message.
   *
   * Use for error conditions that require attention but were handled
   * gracefully. For exceptions, prefer {@link logError}.
   * @param message - The error message
   * @param context - Optional additional context
   * @example
   * ```typescript
   * logger.error('Failed to validate tool input', { toolName: 'Bash', reason: 'empty command' });
   * ```
   */
  error(message, context) {
    this.emit("error", message, context);
  }
  /**
   * Logs a structured error with full error details.
   *
   * Use this method when logging caught exceptions to capture the full
   * error context including name, message, stack trace, and cause chain.
   * @param error - The error to log
   * @param message - Human-readable description of what failed
   * @param context - Optional additional context
   * @example
   * ```typescript
   * try {
   *   await dangerousOperation();
   * } catch (err) {
   *   logger.logError(err, 'Failed to execute dangerous operation', {
   *     operation: 'delete',
   *     target: '/important/file.txt'
   *   });
   * }
   * ```
   */
  logError(error2, message, context) {
    const errorInfo = this.extractErrorInfo(error2);
    const event = {
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      level: "error",
      hookType: this.currentHookType,
      message,
      input: this.currentInput,
      error: errorInfo,
      context
    };
    this.deliverEvent(event);
  }
  /**
   * Subscribes a handler to log events at the specified level.
   *
   * The handler will be called for every log event at the specified level.
   * Returns an unsubscribe function that should be called when the handler
   * is no longer needed.
   * @param level - The log level to subscribe to
   * @param handler - The handler function to call for each event
   * @returns A function to unsubscribe the handler
   * @example
   * ```typescript
   * // Subscribe to error events
   * const unsubscribe = logger.on('error', (event) => {
   *   console.error(`[${event.hookType}] ${event.message}`);
   *   if (event.error) {
   *     console.error(event.error.stack);
   *   }
   * });
   *
   * // Later, clean up
   * unsubscribe();
   * ```
   * @example
   * ```typescript
   * // Forward to external logging library
   * import pino from 'pino';
   * const pinoLogger = pino();
   *
   * logger.on('info', (event) => pinoLogger.info(event, event.message));
   * logger.on('warn', (event) => pinoLogger.warn(event, event.message));
   * logger.on('error', (event) => pinoLogger.error(event, event.message));
   * ```
   */
  on(level, handler) {
    const levelHandlers = this.handlers.get(level);
    if (levelHandlers) {
      levelHandlers.add(handler);
    }
    return () => {
      levelHandlers?.delete(handler);
    };
  }
  /**
   * Sets the current hook context for enriching log events.
   *
   * This is called internally by the runtime before invoking hook handlers.
   * You typically don't need to call this directly.
   * @param hookType - The agent event name being executed
   * @param input - The hook input data
   * @internal
   */
  setContext(hookType, input) {
    this.currentHookType = hookType;
    this.currentInput = input;
  }
  /**
   * Clears the current hook context.
   *
   * Called internally by the runtime after hook execution completes.
   * @internal
   */
  clearContext() {
    this.currentHookType = void 0;
    this.currentInput = void 0;
  }
  /**
   * Configures the log file path at runtime.
   *
   * Call this to enable or change file logging. Setting to `null` disables
   * file logging (but doesn't close existing file handle immediately).
   * @param filePath - Path to the log file, or null to disable
   * @example
   * ```typescript
   * // Enable file logging at runtime
   * logger.setLogFile('/var/log/agent-hooks.log');
   *
   * // Disable file logging
   * logger.setLogFile(null);
   * ```
   */
  setLogFile(filePath) {
    if (this.logFileFd !== null) {
      try {
        closeSync(this.logFileFd);
      } catch (closeError) {
        process.stderr.write(`[agent-hooks] Failed to close log file: ${String(closeError)}
`);
      }
      this.logFileFd = null;
    }
    this.logFilePath = filePath;
    this.fileInitialized = false;
  }
  /**
   * Closes all resources held by the logger.
   *
   * Call this during graceful shutdown to ensure all log data is flushed.
   * @example
   * ```typescript
   * process.on('exit', () => {
   *   logger.close();
   * });
   * ```
   */
  close() {
    if (this.logFileFd !== null) {
      try {
        closeSync(this.logFileFd);
      } catch (closeError) {
        process.stderr.write(`[agent-hooks] Failed to close log file: ${String(closeError)}
`);
      }
      this.logFileFd = null;
    }
    this.fileInitialized = false;
  }
  /**
   * Checks if there are any active handlers or destinations.
   *
   * Returns true if any handlers are registered or file logging is enabled.
   * @returns Whether the logger has any active output destinations
   */
  hasDestinations() {
    for (const handlers of this.handlers.values()) {
      if (handlers.size > 0)
        return true;
    }
    return this.logFilePath !== null;
  }
  // ============================================================================
  // Private Methods
  // ============================================================================
  /**
   * Emits a log event.
   * @param level - The severity level of the event
   * @param message - The log message
   * @param context - Optional additional context data
   */
  emit(level, message, context) {
    const event = {
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      level,
      hookType: this.currentHookType,
      message,
      input: this.currentInput,
      context
    };
    this.deliverEvent(event);
  }
  /**
   * Delivers an event to all registered destinations.
   * @param event - The log event to deliver
   */
  deliverEvent(event) {
    const levelHandlers = this.handlers.get(event.level);
    if (levelHandlers) {
      for (const handler of levelHandlers) {
        try {
          handler(event);
        } catch (handlerError) {
          process.stderr.write(`[agent-hooks] Log handler error: ${String(handlerError)}
`);
        }
      }
    }
    this.writeToFile(event);
  }
  /**
   * Writes an event to the log file.
   * @param event - The log event to write
   */
  writeToFile(event) {
    if (!this.logFilePath)
      return;
    if (!this.fileInitialized) {
      this.initializeFile();
    }
    if (this.logFileFd === null)
      return;
    try {
      const line = `${JSON.stringify(event)}
`;
      writeSync(this.logFileFd, line);
    } catch (writeError) {
      this.logFileFd = null;
      this.fileInitialized = false;
      process.stderr.write(`[agent-hooks] Log file write failed: ${String(writeError)}
`);
    }
  }
  /**
   * Initializes the log file for writing.
   */
  initializeFile() {
    this.fileInitialized = true;
    if (!this.logFilePath)
      return;
    try {
      const dir = dirname(this.logFilePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      this.logFileFd = openSync(this.logFilePath, "a");
    } catch {
      this.logFileFd = null;
    }
  }
  /**
   * Extracts structured error information from an unknown error.
   * @param error - The error to extract information from
   * @returns Structured error information
   */
  extractErrorInfo(error2) {
    if (error2 instanceof Error) {
      const info = {
        name: error2.name,
        message: error2.message,
        stack: error2.stack
      };
      if (error2.cause !== void 0) {
        info.cause = this.extractErrorInfo(error2.cause);
      }
      return info;
    }
    return {
      name: "UnknownError",
      message: String(error2)
    };
  }
};
var logger = new Logger({
  logEnvVar: process.env.AGENT_HOOKS_LOG_ENV_VAR ?? "AGENT_HOOKS_LOG_FILE"
});

// node_modules/@goodfoot/agent-hooks/dist/agents/codex/constants.js
var EVENTS_WITH_TEXT_OUTPUT = /* @__PURE__ */ new Set(["SessionStart", "UserPromptSubmit", "SubagentStart"]);

// node_modules/@goodfoot/agent-hooks/dist/agents/codex/events.js
var HOOK_EVENT_NAMES = [
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "UserPromptSubmit",
  "SessionStart",
  "SubagentStart",
  "Stop",
  "SubagentStop",
  "PreCompact",
  "PostCompact"
];
var EXCLUDED_FROM_ADVISORY = [
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "Stop",
  "SubagentStop",
  "PreCompact",
  "PostCompact"
];
var ADVISORY_EVENTS = HOOK_EVENT_NAMES.filter((eventName) => !EXCLUDED_FROM_ADVISORY.includes(eventName));

// node_modules/@goodfoot/agent-hooks/dist/core/define-hook.js
function defineHook(eventName, config, handler, policyGate) {
  if (policyGate !== void 0) {
    let accepted;
    try {
      accepted = policyGate(eventName, config.unexpectedError);
    } catch (error2) {
      throw new Error(`Policy gate rejected "${eventName}": ${error2 instanceof Error ? error2.message : String(error2)}`);
    }
    if (!accepted) {
      throw new Error(`Policy gate rejected "${eventName}"`);
    }
  }
  const hookFn = async (input, context) => {
    return await handler(input, context);
  };
  hookFn.eventName = eventName;
  hookFn.matcher = config.matcher;
  hookFn.timeout = config.timeout;
  hookFn.unexpectedError = config.unexpectedError;
  hookFn.onUnexpectedError = config.onUnexpectedError;
  hookFn.createContext = config.createContext;
  return hookFn;
}

// node_modules/@goodfoot/agent-hooks/dist/agents/codex/hooks.js
var advisoryPolicyGate = (eventName, policy) => policy !== "continue" || ADVISORY_EVENTS.includes(eventName);
function createHookFunction(hookEventName, config, handler) {
  const coreConfig = {
    matcher: "matcher" in config ? config.matcher : void 0,
    timeout: config.timeout,
    unexpectedError: config.unexpectedError,
    onUnexpectedError: config.onUnexpectedError
  };
  const hookFn = defineHook(hookEventName, coreConfig, handler, advisoryPolicyGate);
  const codexFn = hookFn;
  codexFn.hookEventName = hookEventName;
  codexFn.statusMessage = config.statusMessage;
  return codexFn;
}
function postToolUseHook(config, handler) {
  return createHookFunction("PostToolUse", config, handler);
}

// node_modules/@goodfoot/agent-hooks/dist/core/stdin.js
async function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (chunk) => {
      chunks.push(chunk);
    });
    process.stdin.on("end", () => {
      resolve(chunks.join(""));
    });
    process.stdin.on("error", (error2) => {
      reject(error2);
    });
  });
}
function parseStdinJson(stdinContent) {
  return JSON.parse(stdinContent);
}

// node_modules/@goodfoot/agent-hooks/dist/core/transport.js
var HookBlockError = class extends Error {
  /**
   * Optional structured fields carried alongside the block reason (e.g.
   * extra wire fields the agent's translation may forward).
   */
  fields;
  /**
   * @param message - The block reason; becomes the error `message`.
   * @param fields - Optional additional structured fields.
   */
  constructor(message, fields) {
    super(message);
    this.name = "HookBlockError";
    this.fields = fields;
  }
};
var FALLBACK_EXIT_ERROR = 1;
var FALLBACK_EXIT_SUCCESS = 0;
function reportUnexpectedError(onUnexpectedError, error2, phase) {
  try {
    onUnexpectedError?.(error2, phase);
  } catch {
  }
  try {
    logger.logError(error2, `Unexpected error in ${phase} phase (fail-open)`, { phase });
  } catch {
  }
}
function cleanup(policy, onUnexpectedError) {
  try {
    logger.clearContext();
    logger.close();
  } catch (error2) {
    if (policy !== "continue") {
      throw error2;
    }
    reportUnexpectedError(onUnexpectedError, error2, "cleanup");
  }
}
function classify(error2, phase, policy, onUnexpectedError) {
  if (error2 instanceof HookBlockError) {
    return { kind: "block", error: error2 };
  }
  if (policy === "continue") {
    reportUnexpectedError(onUnexpectedError, error2, phase);
    return { kind: "response", output: void 0 };
  }
  return { kind: "handlerError", error: error2, phase };
}
function writeStream(stream, content) {
  return new Promise((resolve, reject) => {
    stream.write(content, (error2) => {
      if (error2)
        reject(error2);
      else
        resolve();
    });
  });
}
async function writeUnexpectedErrorStderr(error2) {
  if (error2 instanceof Error) {
    await writeStream(process.stderr, `${error2.stack ?? error2.message}
`);
  } else {
    await writeStream(process.stderr, `${String(error2)}
`);
  }
}
function cleanupQuietly() {
  try {
    logger.clearContext();
    logger.close();
  } catch {
  }
}
async function drive(transport, hookFn) {
  const policy = hookFn.unexpectedError ?? "error";
  const onUnexpectedError = hookFn.onUnexpectedError;
  const outcome = await (async () => {
    let stdinContent;
    try {
      stdinContent = await readStdin();
    } catch (error2) {
      logger.logError(error2, "Failed to read stdin");
      return classify(error2, "read", policy, onUnexpectedError);
    }
    let input;
    try {
      input = parseStdinJson(stdinContent);
    } catch (error2) {
      logger.logError(error2, "Failed to parse stdin JSON");
      return classify(error2, "parse", policy, onUnexpectedError);
    }
    logger.setContext(hookFn.eventName, input);
    const context = hookFn.createContext?.(input) ?? { logger };
    try {
      const result = await hookFn(input, context);
      if (result === null || result === void 0) {
        return { kind: "response", output: void 0 };
      }
      const raw = transport.rawStdout?.(result);
      return raw !== void 0 ? { kind: "rawStdout", stdout: raw } : { kind: "response", output: result };
    } catch (error2) {
      return classify(error2, "handler", policy, onUnexpectedError);
    }
  })();
  let finalized;
  try {
    finalized = transport.finalize(outcome);
  } catch (error2) {
    if (policy === "continue") {
      reportUnexpectedError(onUnexpectedError, error2, "serialize");
      cleanupQuietly();
      process.exit(FALLBACK_EXIT_SUCCESS);
    }
    await writeUnexpectedErrorStderr(error2);
    cleanupQuietly();
    process.exit(FALLBACK_EXIT_ERROR);
  }
  try {
    cleanup(policy, onUnexpectedError);
  } catch (error2) {
    await writeUnexpectedErrorStderr(error2);
    process.exit(FALLBACK_EXIT_ERROR);
  }
  if (finalized.stderr !== void 0) {
    await writeStream(process.stderr, finalized.stderr);
  }
  if (finalized.stdout !== void 0) {
    try {
      await writeStream(process.stdout, finalized.stdout);
    } catch (error2) {
      if (policy === "continue") {
        reportUnexpectedError(onUnexpectedError, error2, "write");
        cleanupQuietly();
        process.exit(FALLBACK_EXIT_SUCCESS);
      }
      await writeUnexpectedErrorStderr(error2);
      cleanupQuietly();
      process.exit(FALLBACK_EXIT_ERROR);
    }
  }
  process.exit(finalized.exitCode);
}

// node_modules/@goodfoot/agent-hooks/dist/agents/codex/outputs.js
var EXIT_CODES = {
  SUCCESS: 0,
  ERROR: 1,
  BLOCK: 2
};
var BlockError = class extends HookBlockError {
  reason;
  constructor(reason) {
    super(reason);
    this.name = "BlockError";
    this.reason = reason;
  }
};
function omitUndefined(value) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== void 0));
}
function buildOutput(type, stdout, stderr) {
  return {
    _type: type,
    stdout: omitUndefined(stdout),
    ...stderr !== void 0 ? { stderr } : {}
  };
}
function postToolUseOutput(options = {}) {
  const hasSpecific = options.additionalContext !== void 0 || options.updatedMCPToolOutput !== void 0;
  const hookSpecificOutput = hasSpecific ? omitUndefined({
    hookEventName: "PostToolUse",
    additionalContext: options.additionalContext,
    updatedMCPToolOutput: options.updatedMCPToolOutput
  }) : void 0;
  return buildOutput("PostToolUse", {
    continue: options.continue,
    stopReason: options.stopReason,
    suppressOutput: options.suppressOutput,
    systemMessage: options.systemMessage,
    decision: options.decision,
    reason: options.reason,
    hookSpecificOutput
  });
}
function userPromptSubmitOutput(options = {}) {
  const hookSpecificOutput = options.additionalContext !== void 0 ? {
    hookEventName: "UserPromptSubmit",
    additionalContext: options.additionalContext
  } : void 0;
  return buildOutput("UserPromptSubmit", {
    continue: options.continue,
    stopReason: options.stopReason,
    suppressOutput: options.suppressOutput,
    systemMessage: options.systemMessage,
    decision: options.decision,
    reason: options.reason,
    hookSpecificOutput
  });
}
function sessionStartOutput(options = {}) {
  const hookSpecificOutput = options.additionalContext !== void 0 ? {
    hookEventName: "SessionStart",
    additionalContext: options.additionalContext
  } : void 0;
  return buildOutput("SessionStart", {
    continue: options.continue,
    stopReason: options.stopReason,
    suppressOutput: options.suppressOutput,
    systemMessage: options.systemMessage,
    hookSpecificOutput
  });
}
function subagentStartOutput(options = {}) {
  const hookSpecificOutput = options.additionalContext !== void 0 ? {
    hookEventName: "SubagentStart",
    additionalContext: options.additionalContext
  } : void 0;
  return buildOutput("SubagentStart", {
    continue: options.continue,
    stopReason: options.stopReason,
    suppressOutput: options.suppressOutput,
    systemMessage: options.systemMessage,
    hookSpecificOutput
  });
}

// node_modules/@goodfoot/agent-hooks/dist/agents/codex/transport.js
function convertToHookOutput(output) {
  return output.stderr !== void 0 ? { stdout: output.stdout, stderr: output.stderr } : { stdout: output.stdout };
}
function formatErrorText(error2) {
  return error2 instanceof Error ? `${error2.stack ?? error2.message}
` : `${String(error2)}
`;
}
function normalizeStringOutput(hookEventName, result) {
  if (!EVENTS_WITH_TEXT_OUTPUT.has(hookEventName)) {
    throw new Error(`${hookEventName} hooks cannot return plain text`);
  }
  if (hookEventName === "SessionStart") {
    return sessionStartOutput({ additionalContext: result });
  }
  if (hookEventName === "SubagentStart") {
    return subagentStartOutput({ additionalContext: result });
  }
  return userPromptSubmitOutput({ additionalContext: result });
}
function createCodexTransport() {
  return {
    finalize(outcome) {
      switch (outcome.kind) {
        case "response":
        case "rawStdout": {
          const stdoutJson = outcome.kind === "response" && outcome.output !== null && outcome.output !== void 0 ? JSON.stringify(convertToHookOutput(outcome.output).stdout) : "{}";
          return { stdout: stdoutJson, exitCode: EXIT_CODES.SUCCESS };
        }
        case "block": {
          const reason = outcome.error instanceof BlockError ? outcome.error.reason : outcome.error.message;
          return { stderr: `${reason}
`, exitCode: EXIT_CODES.BLOCK };
        }
        case "handlerError": {
          return { stderr: formatErrorText(outcome.error), exitCode: EXIT_CODES.ERROR };
        }
      }
    }
  };
}
async function execute(hookFn) {
  const eventName = hookFn.hookEventName;
  const composed = ((input, context) => {
    const result = hookFn(input, context);
    const normalize = (value) => {
      if (typeof value === "string") {
        return normalizeStringOutput(eventName, value);
      }
      return value;
    };
    return result instanceof Promise ? result.then(normalize) : normalize(result);
  });
  composed.eventName = hookFn.eventName ?? eventName;
  composed.matcher = hookFn.matcher;
  composed.timeout = hookFn.timeout;
  composed.unexpectedError = hookFn.unexpectedError;
  composed.onUnexpectedError = hookFn.onUnexpectedError;
  composed.createContext = hookFn.createContext;
  await drive(createCodexTransport(), composed);
}

// packages/typescript-hooks/src/shared/codex-patch.ts
import path from "node:path";
function parseCodexPatch(toolInput, cwd) {
  if (typeof toolInput !== "object" || toolInput === null || !("command" in toolInput) || typeof toolInput.command !== "string") {
    throw new Error("Expected apply_patch tool_input.command to contain patch text");
  }
  const lines = toolInput.command.trim().split(/\r?\n/);
  if (lines.shift() !== "*** Begin Patch" || lines.pop() !== "*** End Patch") {
    throw new Error("Invalid apply_patch envelope");
  }
  const edits = [];
  let edit;
  let mode;
  let oldLines = [];
  let newLines = [];
  const flush = () => {
    if (edit && (oldLines.length || newLines.length)) {
      edit.chunks.push({ oldContent: oldLines.join("\n"), newContent: newLines.join("\n") });
    }
    oldLines = [];
    newLines = [];
  };
  for (const line of lines) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header) {
      flush();
      mode = header[1] === "Add" ? "add" : header[1] === "Delete" ? "delete" : "update";
      edit = { filePath: path.resolve(cwd, header[2]), deleted: mode === "delete", chunks: [] };
      edits.push(edit);
    } else if (line.startsWith("*** Move to: ") && edit && mode === "update") {
      edit.filePath = path.resolve(cwd, line.slice("*** Move to: ".length));
    } else if ((line === "@@" || line.startsWith("@@ ") || line === "*** End of File") && mode === "update") {
      flush();
    } else if (edit && mode === "add" && line.startsWith("+")) {
      newLines.push(line.slice(1));
    } else if (edit && mode === "update" && line.startsWith("+")) {
      newLines.push(line.slice(1));
    } else if (edit && mode === "update" && line.startsWith("-")) {
      oldLines.push(line.slice(1));
    } else if (edit && mode === "update" && (line.startsWith(" ") || line === "")) {
      const content = line.slice(1);
      oldLines.push(content);
      newLines.push(content);
    } else {
      throw new Error(`Unrecognized apply_patch line: ${line}`);
    }
  }
  flush();
  return edits;
}

// packages/typescript-hooks/src/shared/validation.ts
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import path2 from "node:path";

// packages/typescript-hooks/node_modules/typescript/enums/modifierFlags.js
var ModifierFlags;
(function(ModifierFlags2) {
  ModifierFlags2[ModifierFlags2["None"] = 0] = "None";
  ModifierFlags2[ModifierFlags2["Public"] = 1] = "Public";
  ModifierFlags2[ModifierFlags2["Private"] = 2] = "Private";
  ModifierFlags2[ModifierFlags2["Protected"] = 4] = "Protected";
  ModifierFlags2[ModifierFlags2["Readonly"] = 8] = "Readonly";
  ModifierFlags2[ModifierFlags2["Override"] = 16] = "Override";
  ModifierFlags2[ModifierFlags2["Export"] = 32] = "Export";
  ModifierFlags2[ModifierFlags2["Abstract"] = 64] = "Abstract";
  ModifierFlags2[ModifierFlags2["Ambient"] = 128] = "Ambient";
  ModifierFlags2[ModifierFlags2["Static"] = 256] = "Static";
  ModifierFlags2[ModifierFlags2["Accessor"] = 512] = "Accessor";
  ModifierFlags2[ModifierFlags2["Async"] = 1024] = "Async";
  ModifierFlags2[ModifierFlags2["Default"] = 2048] = "Default";
  ModifierFlags2[ModifierFlags2["Const"] = 4096] = "Const";
  ModifierFlags2[ModifierFlags2["In"] = 8192] = "In";
  ModifierFlags2[ModifierFlags2["Out"] = 16384] = "Out";
  ModifierFlags2[ModifierFlags2["Decorator"] = 32768] = "Decorator";
  ModifierFlags2[ModifierFlags2["Deprecated"] = 65536] = "Deprecated";
  ModifierFlags2[ModifierFlags2["JSDocPublic"] = 8388608] = "JSDocPublic";
  ModifierFlags2[ModifierFlags2["JSDocPrivate"] = 16777216] = "JSDocPrivate";
  ModifierFlags2[ModifierFlags2["JSDocProtected"] = 33554432] = "JSDocProtected";
  ModifierFlags2[ModifierFlags2["JSDocReadonly"] = 67108864] = "JSDocReadonly";
  ModifierFlags2[ModifierFlags2["JSDocOverride"] = 134217728] = "JSDocOverride";
  ModifierFlags2[ModifierFlags2["HasComputedJSDocModifiers"] = 268435456] = "HasComputedJSDocModifiers";
  ModifierFlags2[ModifierFlags2["HasComputedFlags"] = 536870912] = "HasComputedFlags";
  ModifierFlags2[ModifierFlags2["SyntacticOrJSDocModifiers"] = 31] = "SyntacticOrJSDocModifiers";
  ModifierFlags2[ModifierFlags2["SyntacticOnlyModifiers"] = 65504] = "SyntacticOnlyModifiers";
  ModifierFlags2[ModifierFlags2["SyntacticModifiers"] = 65535] = "SyntacticModifiers";
  ModifierFlags2[ModifierFlags2["JSDocCacheOnlyModifiers"] = 260046848] = "JSDocCacheOnlyModifiers";
  ModifierFlags2[ModifierFlags2["JSDocOnlyModifiers"] = 65536] = "JSDocOnlyModifiers";
  ModifierFlags2[ModifierFlags2["NonCacheOnlyModifiers"] = 131071] = "NonCacheOnlyModifiers";
  ModifierFlags2[ModifierFlags2["AccessibilityModifier"] = 7] = "AccessibilityModifier";
  ModifierFlags2[ModifierFlags2["ParameterPropertyModifier"] = 31] = "ParameterPropertyModifier";
  ModifierFlags2[ModifierFlags2["NonPublicAccessibilityModifier"] = 6] = "NonPublicAccessibilityModifier";
  ModifierFlags2[ModifierFlags2["TypeScriptModifier"] = 28895] = "TypeScriptModifier";
  ModifierFlags2[ModifierFlags2["ExportDefault"] = 2080] = "ExportDefault";
  ModifierFlags2[ModifierFlags2["All"] = 131071] = "All";
  ModifierFlags2[ModifierFlags2["Modifier"] = 98303] = "Modifier";
  ModifierFlags2[ModifierFlags2["JavaScript"] = 3872] = "JavaScript";
})(ModifierFlags || (ModifierFlags = {}));

// packages/typescript-hooks/node_modules/typescript/enums/nodeFlags.js
var NodeFlags;
(function(NodeFlags2) {
  NodeFlags2[NodeFlags2["None"] = 0] = "None";
  NodeFlags2[NodeFlags2["Let"] = 1] = "Let";
  NodeFlags2[NodeFlags2["Const"] = 2] = "Const";
  NodeFlags2[NodeFlags2["Using"] = 4] = "Using";
  NodeFlags2[NodeFlags2["Reparsed"] = 8] = "Reparsed";
  NodeFlags2[NodeFlags2["Synthesized"] = 16] = "Synthesized";
  NodeFlags2[NodeFlags2["OptionalChain"] = 32] = "OptionalChain";
  NodeFlags2[NodeFlags2["ExportContext"] = 64] = "ExportContext";
  NodeFlags2[NodeFlags2["ContainsThis"] = 128] = "ContainsThis";
  NodeFlags2[NodeFlags2["HasImplicitReturn"] = 256] = "HasImplicitReturn";
  NodeFlags2[NodeFlags2["HasExplicitReturn"] = 512] = "HasExplicitReturn";
  NodeFlags2[NodeFlags2["DisallowInContext"] = 1024] = "DisallowInContext";
  NodeFlags2[NodeFlags2["YieldContext"] = 2048] = "YieldContext";
  NodeFlags2[NodeFlags2["DecoratorContext"] = 4096] = "DecoratorContext";
  NodeFlags2[NodeFlags2["AwaitContext"] = 8192] = "AwaitContext";
  NodeFlags2[NodeFlags2["DisallowConditionalTypesContext"] = 16384] = "DisallowConditionalTypesContext";
  NodeFlags2[NodeFlags2["ThisNodeHasError"] = 32768] = "ThisNodeHasError";
  NodeFlags2[NodeFlags2["JavaScriptFile"] = 65536] = "JavaScriptFile";
  NodeFlags2[NodeFlags2["ThisNodeOrAnySubNodesHasError"] = 131072] = "ThisNodeOrAnySubNodesHasError";
  NodeFlags2[NodeFlags2["HasAsyncFunctions"] = 262144] = "HasAsyncFunctions";
  NodeFlags2[NodeFlags2["PossiblyContainsDynamicImport"] = 524288] = "PossiblyContainsDynamicImport";
  NodeFlags2[NodeFlags2["PossiblyContainsImportMeta"] = 1048576] = "PossiblyContainsImportMeta";
  NodeFlags2[NodeFlags2["HasJSDoc"] = 2097152] = "HasJSDoc";
  NodeFlags2[NodeFlags2["JSDoc"] = 4194304] = "JSDoc";
  NodeFlags2[NodeFlags2["Ambient"] = 8388608] = "Ambient";
  NodeFlags2[NodeFlags2["InWithStatement"] = 16777216] = "InWithStatement";
  NodeFlags2[NodeFlags2["JsonFile"] = 33554432] = "JsonFile";
  NodeFlags2[NodeFlags2["PossiblyContainsDeprecatedTag"] = 67108864] = "PossiblyContainsDeprecatedTag";
  NodeFlags2[NodeFlags2["Unreachable"] = 134217728] = "Unreachable";
  NodeFlags2[NodeFlags2["ReparserTransformedLiteral"] = 268435456] = "ReparserTransformedLiteral";
  NodeFlags2[NodeFlags2["BlockScoped"] = 7] = "BlockScoped";
  NodeFlags2[NodeFlags2["Constant"] = 6] = "Constant";
  NodeFlags2[NodeFlags2["AwaitUsing"] = 6] = "AwaitUsing";
  NodeFlags2[NodeFlags2["ReachabilityCheckFlags"] = 768] = "ReachabilityCheckFlags";
  NodeFlags2[NodeFlags2["ReachabilityAndEmitFlags"] = 262912] = "ReachabilityAndEmitFlags";
  NodeFlags2[NodeFlags2["ContextFlags"] = 25263104] = "ContextFlags";
  NodeFlags2[NodeFlags2["TypeExcludesFlags"] = 10240] = "TypeExcludesFlags";
  NodeFlags2[NodeFlags2["PermanentlySetIncrementalFlags"] = 1572864] = "PermanentlySetIncrementalFlags";
  NodeFlags2[NodeFlags2["IdentifierHasExtendedUnicodeEscape"] = 128] = "IdentifierHasExtendedUnicodeEscape";
  NodeFlags2[NodeFlags2["IdentifierIsInJSDocNamespace"] = 262144] = "IdentifierIsInJSDocNamespace";
  NodeFlags2[NodeFlags2["NestedNamespace"] = 32] = "NestedNamespace";
})(NodeFlags || (NodeFlags = {}));

// packages/typescript-hooks/node_modules/typescript/enums/outerExpressionKinds.js
var OuterExpressionKinds;
(function(OuterExpressionKinds2) {
  OuterExpressionKinds2[OuterExpressionKinds2["Parentheses"] = 1] = "Parentheses";
  OuterExpressionKinds2[OuterExpressionKinds2["TypeAssertions"] = 2] = "TypeAssertions";
  OuterExpressionKinds2[OuterExpressionKinds2["NonNullAssertions"] = 4] = "NonNullAssertions";
  OuterExpressionKinds2[OuterExpressionKinds2["PartiallyEmittedExpressions"] = 8] = "PartiallyEmittedExpressions";
  OuterExpressionKinds2[OuterExpressionKinds2["ExpressionsWithTypeArguments"] = 16] = "ExpressionsWithTypeArguments";
  OuterExpressionKinds2[OuterExpressionKinds2["Satisfies"] = 32] = "Satisfies";
  OuterExpressionKinds2[OuterExpressionKinds2["ExcludeJSDocTypeAssertion"] = 64] = "ExcludeJSDocTypeAssertion";
  OuterExpressionKinds2[OuterExpressionKinds2["Assignments"] = 128] = "Assignments";
  OuterExpressionKinds2[OuterExpressionKinds2["Comma"] = 256] = "Comma";
  OuterExpressionKinds2[OuterExpressionKinds2["Assertions"] = 38] = "Assertions";
  OuterExpressionKinds2[OuterExpressionKinds2["All"] = 63] = "All";
  OuterExpressionKinds2[OuterExpressionKinds2["AllExceptAssertionsOrExpressionsWithTypeArguments"] = 9] = "AllExceptAssertionsOrExpressionsWithTypeArguments";
  OuterExpressionKinds2[OuterExpressionKinds2["ExpressionTypePassthrough"] = 385] = "ExpressionTypePassthrough";
})(OuterExpressionKinds || (OuterExpressionKinds = {}));

// packages/typescript-hooks/node_modules/typescript/enums/scriptKind.js
var ScriptKind;
(function(ScriptKind2) {
  ScriptKind2[ScriptKind2["Unknown"] = 0] = "Unknown";
  ScriptKind2[ScriptKind2["JS"] = 1] = "JS";
  ScriptKind2[ScriptKind2["JSX"] = 2] = "JSX";
  ScriptKind2[ScriptKind2["TS"] = 3] = "TS";
  ScriptKind2[ScriptKind2["TSX"] = 4] = "TSX";
  ScriptKind2[ScriptKind2["JSON"] = 6] = "JSON";
})(ScriptKind || (ScriptKind = {}));

// packages/typescript-hooks/node_modules/typescript/enums/syntaxKind.js
var SyntaxKind;
(function(SyntaxKind2) {
  SyntaxKind2[SyntaxKind2["Unknown"] = 0] = "Unknown";
  SyntaxKind2[SyntaxKind2["EndOfFile"] = 1] = "EndOfFile";
  SyntaxKind2[SyntaxKind2["SingleLineCommentTrivia"] = 2] = "SingleLineCommentTrivia";
  SyntaxKind2[SyntaxKind2["MultiLineCommentTrivia"] = 3] = "MultiLineCommentTrivia";
  SyntaxKind2[SyntaxKind2["NewLineTrivia"] = 4] = "NewLineTrivia";
  SyntaxKind2[SyntaxKind2["WhitespaceTrivia"] = 5] = "WhitespaceTrivia";
  SyntaxKind2[SyntaxKind2["ConflictMarkerTrivia"] = 6] = "ConflictMarkerTrivia";
  SyntaxKind2[SyntaxKind2["NonTextFileMarkerTrivia"] = 7] = "NonTextFileMarkerTrivia";
  SyntaxKind2[SyntaxKind2["NumericLiteral"] = 8] = "NumericLiteral";
  SyntaxKind2[SyntaxKind2["BigIntLiteral"] = 9] = "BigIntLiteral";
  SyntaxKind2[SyntaxKind2["StringLiteral"] = 10] = "StringLiteral";
  SyntaxKind2[SyntaxKind2["JsxText"] = 11] = "JsxText";
  SyntaxKind2[SyntaxKind2["JsxTextAllWhiteSpaces"] = 12] = "JsxTextAllWhiteSpaces";
  SyntaxKind2[SyntaxKind2["RegularExpressionLiteral"] = 13] = "RegularExpressionLiteral";
  SyntaxKind2[SyntaxKind2["NoSubstitutionTemplateLiteral"] = 14] = "NoSubstitutionTemplateLiteral";
  SyntaxKind2[SyntaxKind2["TemplateHead"] = 15] = "TemplateHead";
  SyntaxKind2[SyntaxKind2["TemplateMiddle"] = 16] = "TemplateMiddle";
  SyntaxKind2[SyntaxKind2["TemplateTail"] = 17] = "TemplateTail";
  SyntaxKind2[SyntaxKind2["OpenBraceToken"] = 18] = "OpenBraceToken";
  SyntaxKind2[SyntaxKind2["CloseBraceToken"] = 19] = "CloseBraceToken";
  SyntaxKind2[SyntaxKind2["OpenParenToken"] = 20] = "OpenParenToken";
  SyntaxKind2[SyntaxKind2["CloseParenToken"] = 21] = "CloseParenToken";
  SyntaxKind2[SyntaxKind2["OpenBracketToken"] = 22] = "OpenBracketToken";
  SyntaxKind2[SyntaxKind2["CloseBracketToken"] = 23] = "CloseBracketToken";
  SyntaxKind2[SyntaxKind2["DotToken"] = 24] = "DotToken";
  SyntaxKind2[SyntaxKind2["DotDotDotToken"] = 25] = "DotDotDotToken";
  SyntaxKind2[SyntaxKind2["SemicolonToken"] = 26] = "SemicolonToken";
  SyntaxKind2[SyntaxKind2["CommaToken"] = 27] = "CommaToken";
  SyntaxKind2[SyntaxKind2["QuestionDotToken"] = 28] = "QuestionDotToken";
  SyntaxKind2[SyntaxKind2["LessThanToken"] = 29] = "LessThanToken";
  SyntaxKind2[SyntaxKind2["LessThanSlashToken"] = 30] = "LessThanSlashToken";
  SyntaxKind2[SyntaxKind2["GreaterThanToken"] = 31] = "GreaterThanToken";
  SyntaxKind2[SyntaxKind2["LessThanEqualsToken"] = 32] = "LessThanEqualsToken";
  SyntaxKind2[SyntaxKind2["GreaterThanEqualsToken"] = 33] = "GreaterThanEqualsToken";
  SyntaxKind2[SyntaxKind2["EqualsEqualsToken"] = 34] = "EqualsEqualsToken";
  SyntaxKind2[SyntaxKind2["ExclamationEqualsToken"] = 35] = "ExclamationEqualsToken";
  SyntaxKind2[SyntaxKind2["EqualsEqualsEqualsToken"] = 36] = "EqualsEqualsEqualsToken";
  SyntaxKind2[SyntaxKind2["ExclamationEqualsEqualsToken"] = 37] = "ExclamationEqualsEqualsToken";
  SyntaxKind2[SyntaxKind2["EqualsGreaterThanToken"] = 38] = "EqualsGreaterThanToken";
  SyntaxKind2[SyntaxKind2["PlusToken"] = 39] = "PlusToken";
  SyntaxKind2[SyntaxKind2["MinusToken"] = 40] = "MinusToken";
  SyntaxKind2[SyntaxKind2["AsteriskToken"] = 41] = "AsteriskToken";
  SyntaxKind2[SyntaxKind2["AsteriskAsteriskToken"] = 42] = "AsteriskAsteriskToken";
  SyntaxKind2[SyntaxKind2["SlashToken"] = 43] = "SlashToken";
  SyntaxKind2[SyntaxKind2["PercentToken"] = 44] = "PercentToken";
  SyntaxKind2[SyntaxKind2["PlusPlusToken"] = 45] = "PlusPlusToken";
  SyntaxKind2[SyntaxKind2["MinusMinusToken"] = 46] = "MinusMinusToken";
  SyntaxKind2[SyntaxKind2["LessThanLessThanToken"] = 47] = "LessThanLessThanToken";
  SyntaxKind2[SyntaxKind2["GreaterThanGreaterThanToken"] = 48] = "GreaterThanGreaterThanToken";
  SyntaxKind2[SyntaxKind2["GreaterThanGreaterThanGreaterThanToken"] = 49] = "GreaterThanGreaterThanGreaterThanToken";
  SyntaxKind2[SyntaxKind2["AmpersandToken"] = 50] = "AmpersandToken";
  SyntaxKind2[SyntaxKind2["BarToken"] = 51] = "BarToken";
  SyntaxKind2[SyntaxKind2["CaretToken"] = 52] = "CaretToken";
  SyntaxKind2[SyntaxKind2["ExclamationToken"] = 53] = "ExclamationToken";
  SyntaxKind2[SyntaxKind2["TildeToken"] = 54] = "TildeToken";
  SyntaxKind2[SyntaxKind2["AmpersandAmpersandToken"] = 55] = "AmpersandAmpersandToken";
  SyntaxKind2[SyntaxKind2["BarBarToken"] = 56] = "BarBarToken";
  SyntaxKind2[SyntaxKind2["QuestionToken"] = 57] = "QuestionToken";
  SyntaxKind2[SyntaxKind2["ColonToken"] = 58] = "ColonToken";
  SyntaxKind2[SyntaxKind2["AtToken"] = 59] = "AtToken";
  SyntaxKind2[SyntaxKind2["QuestionQuestionToken"] = 60] = "QuestionQuestionToken";
  SyntaxKind2[SyntaxKind2["BacktickToken"] = 61] = "BacktickToken";
  SyntaxKind2[SyntaxKind2["HashToken"] = 62] = "HashToken";
  SyntaxKind2[SyntaxKind2["EqualsToken"] = 63] = "EqualsToken";
  SyntaxKind2[SyntaxKind2["PlusEqualsToken"] = 64] = "PlusEqualsToken";
  SyntaxKind2[SyntaxKind2["MinusEqualsToken"] = 65] = "MinusEqualsToken";
  SyntaxKind2[SyntaxKind2["AsteriskEqualsToken"] = 66] = "AsteriskEqualsToken";
  SyntaxKind2[SyntaxKind2["AsteriskAsteriskEqualsToken"] = 67] = "AsteriskAsteriskEqualsToken";
  SyntaxKind2[SyntaxKind2["SlashEqualsToken"] = 68] = "SlashEqualsToken";
  SyntaxKind2[SyntaxKind2["PercentEqualsToken"] = 69] = "PercentEqualsToken";
  SyntaxKind2[SyntaxKind2["LessThanLessThanEqualsToken"] = 70] = "LessThanLessThanEqualsToken";
  SyntaxKind2[SyntaxKind2["GreaterThanGreaterThanEqualsToken"] = 71] = "GreaterThanGreaterThanEqualsToken";
  SyntaxKind2[SyntaxKind2["GreaterThanGreaterThanGreaterThanEqualsToken"] = 72] = "GreaterThanGreaterThanGreaterThanEqualsToken";
  SyntaxKind2[SyntaxKind2["AmpersandEqualsToken"] = 73] = "AmpersandEqualsToken";
  SyntaxKind2[SyntaxKind2["BarEqualsToken"] = 74] = "BarEqualsToken";
  SyntaxKind2[SyntaxKind2["BarBarEqualsToken"] = 75] = "BarBarEqualsToken";
  SyntaxKind2[SyntaxKind2["AmpersandAmpersandEqualsToken"] = 76] = "AmpersandAmpersandEqualsToken";
  SyntaxKind2[SyntaxKind2["QuestionQuestionEqualsToken"] = 77] = "QuestionQuestionEqualsToken";
  SyntaxKind2[SyntaxKind2["CaretEqualsToken"] = 78] = "CaretEqualsToken";
  SyntaxKind2[SyntaxKind2["Identifier"] = 79] = "Identifier";
  SyntaxKind2[SyntaxKind2["PrivateIdentifier"] = 80] = "PrivateIdentifier";
  SyntaxKind2[SyntaxKind2["JSDocCommentTextToken"] = 81] = "JSDocCommentTextToken";
  SyntaxKind2[SyntaxKind2["BreakKeyword"] = 82] = "BreakKeyword";
  SyntaxKind2[SyntaxKind2["CaseKeyword"] = 83] = "CaseKeyword";
  SyntaxKind2[SyntaxKind2["CatchKeyword"] = 84] = "CatchKeyword";
  SyntaxKind2[SyntaxKind2["ClassKeyword"] = 85] = "ClassKeyword";
  SyntaxKind2[SyntaxKind2["ConstKeyword"] = 86] = "ConstKeyword";
  SyntaxKind2[SyntaxKind2["ContinueKeyword"] = 87] = "ContinueKeyword";
  SyntaxKind2[SyntaxKind2["DebuggerKeyword"] = 88] = "DebuggerKeyword";
  SyntaxKind2[SyntaxKind2["DefaultKeyword"] = 89] = "DefaultKeyword";
  SyntaxKind2[SyntaxKind2["DeleteKeyword"] = 90] = "DeleteKeyword";
  SyntaxKind2[SyntaxKind2["DoKeyword"] = 91] = "DoKeyword";
  SyntaxKind2[SyntaxKind2["ElseKeyword"] = 92] = "ElseKeyword";
  SyntaxKind2[SyntaxKind2["EnumKeyword"] = 93] = "EnumKeyword";
  SyntaxKind2[SyntaxKind2["ExportKeyword"] = 94] = "ExportKeyword";
  SyntaxKind2[SyntaxKind2["ExtendsKeyword"] = 95] = "ExtendsKeyword";
  SyntaxKind2[SyntaxKind2["FalseKeyword"] = 96] = "FalseKeyword";
  SyntaxKind2[SyntaxKind2["FinallyKeyword"] = 97] = "FinallyKeyword";
  SyntaxKind2[SyntaxKind2["ForKeyword"] = 98] = "ForKeyword";
  SyntaxKind2[SyntaxKind2["FunctionKeyword"] = 99] = "FunctionKeyword";
  SyntaxKind2[SyntaxKind2["IfKeyword"] = 100] = "IfKeyword";
  SyntaxKind2[SyntaxKind2["ImportKeyword"] = 101] = "ImportKeyword";
  SyntaxKind2[SyntaxKind2["InKeyword"] = 102] = "InKeyword";
  SyntaxKind2[SyntaxKind2["InstanceOfKeyword"] = 103] = "InstanceOfKeyword";
  SyntaxKind2[SyntaxKind2["NewKeyword"] = 104] = "NewKeyword";
  SyntaxKind2[SyntaxKind2["NullKeyword"] = 105] = "NullKeyword";
  SyntaxKind2[SyntaxKind2["ReturnKeyword"] = 106] = "ReturnKeyword";
  SyntaxKind2[SyntaxKind2["SuperKeyword"] = 107] = "SuperKeyword";
  SyntaxKind2[SyntaxKind2["SwitchKeyword"] = 108] = "SwitchKeyword";
  SyntaxKind2[SyntaxKind2["ThisKeyword"] = 109] = "ThisKeyword";
  SyntaxKind2[SyntaxKind2["ThrowKeyword"] = 110] = "ThrowKeyword";
  SyntaxKind2[SyntaxKind2["TrueKeyword"] = 111] = "TrueKeyword";
  SyntaxKind2[SyntaxKind2["TryKeyword"] = 112] = "TryKeyword";
  SyntaxKind2[SyntaxKind2["TypeOfKeyword"] = 113] = "TypeOfKeyword";
  SyntaxKind2[SyntaxKind2["VarKeyword"] = 114] = "VarKeyword";
  SyntaxKind2[SyntaxKind2["VoidKeyword"] = 115] = "VoidKeyword";
  SyntaxKind2[SyntaxKind2["WhileKeyword"] = 116] = "WhileKeyword";
  SyntaxKind2[SyntaxKind2["WithKeyword"] = 117] = "WithKeyword";
  SyntaxKind2[SyntaxKind2["ImplementsKeyword"] = 118] = "ImplementsKeyword";
  SyntaxKind2[SyntaxKind2["InterfaceKeyword"] = 119] = "InterfaceKeyword";
  SyntaxKind2[SyntaxKind2["LetKeyword"] = 120] = "LetKeyword";
  SyntaxKind2[SyntaxKind2["PackageKeyword"] = 121] = "PackageKeyword";
  SyntaxKind2[SyntaxKind2["PrivateKeyword"] = 122] = "PrivateKeyword";
  SyntaxKind2[SyntaxKind2["ProtectedKeyword"] = 123] = "ProtectedKeyword";
  SyntaxKind2[SyntaxKind2["PublicKeyword"] = 124] = "PublicKeyword";
  SyntaxKind2[SyntaxKind2["StaticKeyword"] = 125] = "StaticKeyword";
  SyntaxKind2[SyntaxKind2["YieldKeyword"] = 126] = "YieldKeyword";
  SyntaxKind2[SyntaxKind2["AbstractKeyword"] = 127] = "AbstractKeyword";
  SyntaxKind2[SyntaxKind2["AccessorKeyword"] = 128] = "AccessorKeyword";
  SyntaxKind2[SyntaxKind2["AsKeyword"] = 129] = "AsKeyword";
  SyntaxKind2[SyntaxKind2["AssertsKeyword"] = 130] = "AssertsKeyword";
  SyntaxKind2[SyntaxKind2["AssertKeyword"] = 131] = "AssertKeyword";
  SyntaxKind2[SyntaxKind2["AnyKeyword"] = 132] = "AnyKeyword";
  SyntaxKind2[SyntaxKind2["AsyncKeyword"] = 133] = "AsyncKeyword";
  SyntaxKind2[SyntaxKind2["AwaitKeyword"] = 134] = "AwaitKeyword";
  SyntaxKind2[SyntaxKind2["BooleanKeyword"] = 135] = "BooleanKeyword";
  SyntaxKind2[SyntaxKind2["ConstructorKeyword"] = 136] = "ConstructorKeyword";
  SyntaxKind2[SyntaxKind2["DeclareKeyword"] = 137] = "DeclareKeyword";
  SyntaxKind2[SyntaxKind2["GetKeyword"] = 138] = "GetKeyword";
  SyntaxKind2[SyntaxKind2["InferKeyword"] = 139] = "InferKeyword";
  SyntaxKind2[SyntaxKind2["IntrinsicKeyword"] = 140] = "IntrinsicKeyword";
  SyntaxKind2[SyntaxKind2["IsKeyword"] = 141] = "IsKeyword";
  SyntaxKind2[SyntaxKind2["KeyOfKeyword"] = 142] = "KeyOfKeyword";
  SyntaxKind2[SyntaxKind2["ModuleKeyword"] = 143] = "ModuleKeyword";
  SyntaxKind2[SyntaxKind2["NamespaceKeyword"] = 144] = "NamespaceKeyword";
  SyntaxKind2[SyntaxKind2["NeverKeyword"] = 145] = "NeverKeyword";
  SyntaxKind2[SyntaxKind2["OutKeyword"] = 146] = "OutKeyword";
  SyntaxKind2[SyntaxKind2["ReadonlyKeyword"] = 147] = "ReadonlyKeyword";
  SyntaxKind2[SyntaxKind2["RequireKeyword"] = 148] = "RequireKeyword";
  SyntaxKind2[SyntaxKind2["NumberKeyword"] = 149] = "NumberKeyword";
  SyntaxKind2[SyntaxKind2["ObjectKeyword"] = 150] = "ObjectKeyword";
  SyntaxKind2[SyntaxKind2["SatisfiesKeyword"] = 151] = "SatisfiesKeyword";
  SyntaxKind2[SyntaxKind2["SetKeyword"] = 152] = "SetKeyword";
  SyntaxKind2[SyntaxKind2["StringKeyword"] = 153] = "StringKeyword";
  SyntaxKind2[SyntaxKind2["SymbolKeyword"] = 154] = "SymbolKeyword";
  SyntaxKind2[SyntaxKind2["TypeKeyword"] = 155] = "TypeKeyword";
  SyntaxKind2[SyntaxKind2["UndefinedKeyword"] = 156] = "UndefinedKeyword";
  SyntaxKind2[SyntaxKind2["UniqueKeyword"] = 157] = "UniqueKeyword";
  SyntaxKind2[SyntaxKind2["UnknownKeyword"] = 158] = "UnknownKeyword";
  SyntaxKind2[SyntaxKind2["UsingKeyword"] = 159] = "UsingKeyword";
  SyntaxKind2[SyntaxKind2["FromKeyword"] = 160] = "FromKeyword";
  SyntaxKind2[SyntaxKind2["GlobalKeyword"] = 161] = "GlobalKeyword";
  SyntaxKind2[SyntaxKind2["BigIntKeyword"] = 162] = "BigIntKeyword";
  SyntaxKind2[SyntaxKind2["OverrideKeyword"] = 163] = "OverrideKeyword";
  SyntaxKind2[SyntaxKind2["OfKeyword"] = 164] = "OfKeyword";
  SyntaxKind2[SyntaxKind2["DeferKeyword"] = 165] = "DeferKeyword";
  SyntaxKind2[SyntaxKind2["SourceKeyword"] = 166] = "SourceKeyword";
  SyntaxKind2[SyntaxKind2["QualifiedName"] = 167] = "QualifiedName";
  SyntaxKind2[SyntaxKind2["ComputedPropertyName"] = 168] = "ComputedPropertyName";
  SyntaxKind2[SyntaxKind2["TypeParameter"] = 169] = "TypeParameter";
  SyntaxKind2[SyntaxKind2["Parameter"] = 170] = "Parameter";
  SyntaxKind2[SyntaxKind2["Decorator"] = 171] = "Decorator";
  SyntaxKind2[SyntaxKind2["PropertySignature"] = 172] = "PropertySignature";
  SyntaxKind2[SyntaxKind2["PropertyDeclaration"] = 173] = "PropertyDeclaration";
  SyntaxKind2[SyntaxKind2["MethodSignature"] = 174] = "MethodSignature";
  SyntaxKind2[SyntaxKind2["MethodDeclaration"] = 175] = "MethodDeclaration";
  SyntaxKind2[SyntaxKind2["ClassStaticBlockDeclaration"] = 176] = "ClassStaticBlockDeclaration";
  SyntaxKind2[SyntaxKind2["Constructor"] = 177] = "Constructor";
  SyntaxKind2[SyntaxKind2["GetAccessor"] = 178] = "GetAccessor";
  SyntaxKind2[SyntaxKind2["SetAccessor"] = 179] = "SetAccessor";
  SyntaxKind2[SyntaxKind2["CallSignature"] = 180] = "CallSignature";
  SyntaxKind2[SyntaxKind2["ConstructSignature"] = 181] = "ConstructSignature";
  SyntaxKind2[SyntaxKind2["IndexSignature"] = 182] = "IndexSignature";
  SyntaxKind2[SyntaxKind2["TypePredicate"] = 183] = "TypePredicate";
  SyntaxKind2[SyntaxKind2["TypeReference"] = 184] = "TypeReference";
  SyntaxKind2[SyntaxKind2["FunctionType"] = 185] = "FunctionType";
  SyntaxKind2[SyntaxKind2["ConstructorType"] = 186] = "ConstructorType";
  SyntaxKind2[SyntaxKind2["TypeQuery"] = 187] = "TypeQuery";
  SyntaxKind2[SyntaxKind2["TypeLiteral"] = 188] = "TypeLiteral";
  SyntaxKind2[SyntaxKind2["ArrayType"] = 189] = "ArrayType";
  SyntaxKind2[SyntaxKind2["TupleType"] = 190] = "TupleType";
  SyntaxKind2[SyntaxKind2["OptionalType"] = 191] = "OptionalType";
  SyntaxKind2[SyntaxKind2["RestType"] = 192] = "RestType";
  SyntaxKind2[SyntaxKind2["UnionType"] = 193] = "UnionType";
  SyntaxKind2[SyntaxKind2["IntersectionType"] = 194] = "IntersectionType";
  SyntaxKind2[SyntaxKind2["ConditionalType"] = 195] = "ConditionalType";
  SyntaxKind2[SyntaxKind2["InferType"] = 196] = "InferType";
  SyntaxKind2[SyntaxKind2["ParenthesizedType"] = 197] = "ParenthesizedType";
  SyntaxKind2[SyntaxKind2["ThisType"] = 198] = "ThisType";
  SyntaxKind2[SyntaxKind2["TypeOperator"] = 199] = "TypeOperator";
  SyntaxKind2[SyntaxKind2["IndexedAccessType"] = 200] = "IndexedAccessType";
  SyntaxKind2[SyntaxKind2["MappedType"] = 201] = "MappedType";
  SyntaxKind2[SyntaxKind2["LiteralType"] = 202] = "LiteralType";
  SyntaxKind2[SyntaxKind2["NamedTupleMember"] = 203] = "NamedTupleMember";
  SyntaxKind2[SyntaxKind2["TemplateLiteralType"] = 204] = "TemplateLiteralType";
  SyntaxKind2[SyntaxKind2["TemplateLiteralTypeSpan"] = 205] = "TemplateLiteralTypeSpan";
  SyntaxKind2[SyntaxKind2["ImportType"] = 206] = "ImportType";
  SyntaxKind2[SyntaxKind2["ObjectBindingPattern"] = 207] = "ObjectBindingPattern";
  SyntaxKind2[SyntaxKind2["ArrayBindingPattern"] = 208] = "ArrayBindingPattern";
  SyntaxKind2[SyntaxKind2["BindingElement"] = 209] = "BindingElement";
  SyntaxKind2[SyntaxKind2["ArrayLiteralExpression"] = 210] = "ArrayLiteralExpression";
  SyntaxKind2[SyntaxKind2["ObjectLiteralExpression"] = 211] = "ObjectLiteralExpression";
  SyntaxKind2[SyntaxKind2["PropertyAccessExpression"] = 212] = "PropertyAccessExpression";
  SyntaxKind2[SyntaxKind2["ElementAccessExpression"] = 213] = "ElementAccessExpression";
  SyntaxKind2[SyntaxKind2["CallExpression"] = 214] = "CallExpression";
  SyntaxKind2[SyntaxKind2["NewExpression"] = 215] = "NewExpression";
  SyntaxKind2[SyntaxKind2["TaggedTemplateExpression"] = 216] = "TaggedTemplateExpression";
  SyntaxKind2[SyntaxKind2["TypeAssertionExpression"] = 217] = "TypeAssertionExpression";
  SyntaxKind2[SyntaxKind2["ParenthesizedExpression"] = 218] = "ParenthesizedExpression";
  SyntaxKind2[SyntaxKind2["FunctionExpression"] = 219] = "FunctionExpression";
  SyntaxKind2[SyntaxKind2["ArrowFunction"] = 220] = "ArrowFunction";
  SyntaxKind2[SyntaxKind2["DeleteExpression"] = 221] = "DeleteExpression";
  SyntaxKind2[SyntaxKind2["TypeOfExpression"] = 222] = "TypeOfExpression";
  SyntaxKind2[SyntaxKind2["VoidExpression"] = 223] = "VoidExpression";
  SyntaxKind2[SyntaxKind2["AwaitExpression"] = 224] = "AwaitExpression";
  SyntaxKind2[SyntaxKind2["PrefixUnaryExpression"] = 225] = "PrefixUnaryExpression";
  SyntaxKind2[SyntaxKind2["PostfixUnaryExpression"] = 226] = "PostfixUnaryExpression";
  SyntaxKind2[SyntaxKind2["BinaryExpression"] = 227] = "BinaryExpression";
  SyntaxKind2[SyntaxKind2["ConditionalExpression"] = 228] = "ConditionalExpression";
  SyntaxKind2[SyntaxKind2["TemplateExpression"] = 229] = "TemplateExpression";
  SyntaxKind2[SyntaxKind2["YieldExpression"] = 230] = "YieldExpression";
  SyntaxKind2[SyntaxKind2["SpreadElement"] = 231] = "SpreadElement";
  SyntaxKind2[SyntaxKind2["ClassExpression"] = 232] = "ClassExpression";
  SyntaxKind2[SyntaxKind2["OmittedExpression"] = 233] = "OmittedExpression";
  SyntaxKind2[SyntaxKind2["ExpressionWithTypeArguments"] = 234] = "ExpressionWithTypeArguments";
  SyntaxKind2[SyntaxKind2["AsExpression"] = 235] = "AsExpression";
  SyntaxKind2[SyntaxKind2["NonNullExpression"] = 236] = "NonNullExpression";
  SyntaxKind2[SyntaxKind2["MetaProperty"] = 237] = "MetaProperty";
  SyntaxKind2[SyntaxKind2["SyntheticExpression"] = 238] = "SyntheticExpression";
  SyntaxKind2[SyntaxKind2["SatisfiesExpression"] = 239] = "SatisfiesExpression";
  SyntaxKind2[SyntaxKind2["TemplateSpan"] = 240] = "TemplateSpan";
  SyntaxKind2[SyntaxKind2["SemicolonClassElement"] = 241] = "SemicolonClassElement";
  SyntaxKind2[SyntaxKind2["Block"] = 242] = "Block";
  SyntaxKind2[SyntaxKind2["EmptyStatement"] = 243] = "EmptyStatement";
  SyntaxKind2[SyntaxKind2["VariableStatement"] = 244] = "VariableStatement";
  SyntaxKind2[SyntaxKind2["ExpressionStatement"] = 245] = "ExpressionStatement";
  SyntaxKind2[SyntaxKind2["IfStatement"] = 246] = "IfStatement";
  SyntaxKind2[SyntaxKind2["DoStatement"] = 247] = "DoStatement";
  SyntaxKind2[SyntaxKind2["WhileStatement"] = 248] = "WhileStatement";
  SyntaxKind2[SyntaxKind2["ForStatement"] = 249] = "ForStatement";
  SyntaxKind2[SyntaxKind2["ForInStatement"] = 250] = "ForInStatement";
  SyntaxKind2[SyntaxKind2["ForOfStatement"] = 251] = "ForOfStatement";
  SyntaxKind2[SyntaxKind2["ContinueStatement"] = 252] = "ContinueStatement";
  SyntaxKind2[SyntaxKind2["BreakStatement"] = 253] = "BreakStatement";
  SyntaxKind2[SyntaxKind2["ReturnStatement"] = 254] = "ReturnStatement";
  SyntaxKind2[SyntaxKind2["WithStatement"] = 255] = "WithStatement";
  SyntaxKind2[SyntaxKind2["SwitchStatement"] = 256] = "SwitchStatement";
  SyntaxKind2[SyntaxKind2["LabeledStatement"] = 257] = "LabeledStatement";
  SyntaxKind2[SyntaxKind2["ThrowStatement"] = 258] = "ThrowStatement";
  SyntaxKind2[SyntaxKind2["TryStatement"] = 259] = "TryStatement";
  SyntaxKind2[SyntaxKind2["DebuggerStatement"] = 260] = "DebuggerStatement";
  SyntaxKind2[SyntaxKind2["VariableDeclaration"] = 261] = "VariableDeclaration";
  SyntaxKind2[SyntaxKind2["VariableDeclarationList"] = 262] = "VariableDeclarationList";
  SyntaxKind2[SyntaxKind2["FunctionDeclaration"] = 263] = "FunctionDeclaration";
  SyntaxKind2[SyntaxKind2["ClassDeclaration"] = 264] = "ClassDeclaration";
  SyntaxKind2[SyntaxKind2["InterfaceDeclaration"] = 265] = "InterfaceDeclaration";
  SyntaxKind2[SyntaxKind2["TypeAliasDeclaration"] = 266] = "TypeAliasDeclaration";
  SyntaxKind2[SyntaxKind2["EnumDeclaration"] = 267] = "EnumDeclaration";
  SyntaxKind2[SyntaxKind2["ModuleDeclaration"] = 268] = "ModuleDeclaration";
  SyntaxKind2[SyntaxKind2["ModuleBlock"] = 269] = "ModuleBlock";
  SyntaxKind2[SyntaxKind2["CaseBlock"] = 270] = "CaseBlock";
  SyntaxKind2[SyntaxKind2["NamespaceExportDeclaration"] = 271] = "NamespaceExportDeclaration";
  SyntaxKind2[SyntaxKind2["ImportEqualsDeclaration"] = 272] = "ImportEqualsDeclaration";
  SyntaxKind2[SyntaxKind2["ImportDeclaration"] = 273] = "ImportDeclaration";
  SyntaxKind2[SyntaxKind2["ImportClause"] = 274] = "ImportClause";
  SyntaxKind2[SyntaxKind2["NamespaceImport"] = 275] = "NamespaceImport";
  SyntaxKind2[SyntaxKind2["NamedImports"] = 276] = "NamedImports";
  SyntaxKind2[SyntaxKind2["ImportSpecifier"] = 277] = "ImportSpecifier";
  SyntaxKind2[SyntaxKind2["ExportAssignment"] = 278] = "ExportAssignment";
  SyntaxKind2[SyntaxKind2["ExportDeclaration"] = 279] = "ExportDeclaration";
  SyntaxKind2[SyntaxKind2["NamedExports"] = 280] = "NamedExports";
  SyntaxKind2[SyntaxKind2["NamespaceExport"] = 281] = "NamespaceExport";
  SyntaxKind2[SyntaxKind2["ExportSpecifier"] = 282] = "ExportSpecifier";
  SyntaxKind2[SyntaxKind2["MissingDeclaration"] = 283] = "MissingDeclaration";
  SyntaxKind2[SyntaxKind2["ExternalModuleReference"] = 284] = "ExternalModuleReference";
  SyntaxKind2[SyntaxKind2["JsxElement"] = 285] = "JsxElement";
  SyntaxKind2[SyntaxKind2["JsxSelfClosingElement"] = 286] = "JsxSelfClosingElement";
  SyntaxKind2[SyntaxKind2["JsxOpeningElement"] = 287] = "JsxOpeningElement";
  SyntaxKind2[SyntaxKind2["JsxClosingElement"] = 288] = "JsxClosingElement";
  SyntaxKind2[SyntaxKind2["JsxFragment"] = 289] = "JsxFragment";
  SyntaxKind2[SyntaxKind2["JsxOpeningFragment"] = 290] = "JsxOpeningFragment";
  SyntaxKind2[SyntaxKind2["JsxClosingFragment"] = 291] = "JsxClosingFragment";
  SyntaxKind2[SyntaxKind2["JsxAttribute"] = 292] = "JsxAttribute";
  SyntaxKind2[SyntaxKind2["JsxAttributes"] = 293] = "JsxAttributes";
  SyntaxKind2[SyntaxKind2["JsxSpreadAttribute"] = 294] = "JsxSpreadAttribute";
  SyntaxKind2[SyntaxKind2["JsxExpression"] = 295] = "JsxExpression";
  SyntaxKind2[SyntaxKind2["JsxNamespacedName"] = 296] = "JsxNamespacedName";
  SyntaxKind2[SyntaxKind2["CaseClause"] = 297] = "CaseClause";
  SyntaxKind2[SyntaxKind2["DefaultClause"] = 298] = "DefaultClause";
  SyntaxKind2[SyntaxKind2["HeritageClause"] = 299] = "HeritageClause";
  SyntaxKind2[SyntaxKind2["CatchClause"] = 300] = "CatchClause";
  SyntaxKind2[SyntaxKind2["ImportAttributes"] = 301] = "ImportAttributes";
  SyntaxKind2[SyntaxKind2["ImportAttribute"] = 302] = "ImportAttribute";
  SyntaxKind2[SyntaxKind2["PropertyAssignment"] = 303] = "PropertyAssignment";
  SyntaxKind2[SyntaxKind2["ShorthandPropertyAssignment"] = 304] = "ShorthandPropertyAssignment";
  SyntaxKind2[SyntaxKind2["SpreadAssignment"] = 305] = "SpreadAssignment";
  SyntaxKind2[SyntaxKind2["EnumMember"] = 306] = "EnumMember";
  SyntaxKind2[SyntaxKind2["SourceFile"] = 307] = "SourceFile";
  SyntaxKind2[SyntaxKind2["JSDocTypeExpression"] = 308] = "JSDocTypeExpression";
  SyntaxKind2[SyntaxKind2["JSDocNameReference"] = 309] = "JSDocNameReference";
  SyntaxKind2[SyntaxKind2["JSDocAllType"] = 310] = "JSDocAllType";
  SyntaxKind2[SyntaxKind2["JSDocNullableType"] = 311] = "JSDocNullableType";
  SyntaxKind2[SyntaxKind2["JSDocNonNullableType"] = 312] = "JSDocNonNullableType";
  SyntaxKind2[SyntaxKind2["JSDocOptionalType"] = 313] = "JSDocOptionalType";
  SyntaxKind2[SyntaxKind2["JSDocVariadicType"] = 314] = "JSDocVariadicType";
  SyntaxKind2[SyntaxKind2["JSDoc"] = 315] = "JSDoc";
  SyntaxKind2[SyntaxKind2["JSDocText"] = 316] = "JSDocText";
  SyntaxKind2[SyntaxKind2["JSDocTypeLiteral"] = 317] = "JSDocTypeLiteral";
  SyntaxKind2[SyntaxKind2["JSDocSignature"] = 318] = "JSDocSignature";
  SyntaxKind2[SyntaxKind2["JSDocLink"] = 319] = "JSDocLink";
  SyntaxKind2[SyntaxKind2["JSDocLinkCode"] = 320] = "JSDocLinkCode";
  SyntaxKind2[SyntaxKind2["JSDocLinkPlain"] = 321] = "JSDocLinkPlain";
  SyntaxKind2[SyntaxKind2["JSDocUnknownTag"] = 322] = "JSDocUnknownTag";
  SyntaxKind2[SyntaxKind2["JSDocAugmentsTag"] = 323] = "JSDocAugmentsTag";
  SyntaxKind2[SyntaxKind2["JSDocImplementsTag"] = 324] = "JSDocImplementsTag";
  SyntaxKind2[SyntaxKind2["JSDocDeprecatedTag"] = 325] = "JSDocDeprecatedTag";
  SyntaxKind2[SyntaxKind2["JSDocPublicTag"] = 326] = "JSDocPublicTag";
  SyntaxKind2[SyntaxKind2["JSDocPrivateTag"] = 327] = "JSDocPrivateTag";
  SyntaxKind2[SyntaxKind2["JSDocProtectedTag"] = 328] = "JSDocProtectedTag";
  SyntaxKind2[SyntaxKind2["JSDocReadonlyTag"] = 329] = "JSDocReadonlyTag";
  SyntaxKind2[SyntaxKind2["JSDocOverrideTag"] = 330] = "JSDocOverrideTag";
  SyntaxKind2[SyntaxKind2["JSDocCallbackTag"] = 331] = "JSDocCallbackTag";
  SyntaxKind2[SyntaxKind2["JSDocOverloadTag"] = 332] = "JSDocOverloadTag";
  SyntaxKind2[SyntaxKind2["JSDocParameterTag"] = 333] = "JSDocParameterTag";
  SyntaxKind2[SyntaxKind2["JSDocReturnTag"] = 334] = "JSDocReturnTag";
  SyntaxKind2[SyntaxKind2["JSDocThisTag"] = 335] = "JSDocThisTag";
  SyntaxKind2[SyntaxKind2["JSDocTypeTag"] = 336] = "JSDocTypeTag";
  SyntaxKind2[SyntaxKind2["JSDocTemplateTag"] = 337] = "JSDocTemplateTag";
  SyntaxKind2[SyntaxKind2["JSDocTypedefTag"] = 338] = "JSDocTypedefTag";
  SyntaxKind2[SyntaxKind2["JSDocSeeTag"] = 339] = "JSDocSeeTag";
  SyntaxKind2[SyntaxKind2["JSDocPropertyTag"] = 340] = "JSDocPropertyTag";
  SyntaxKind2[SyntaxKind2["JSDocThrowsTag"] = 341] = "JSDocThrowsTag";
  SyntaxKind2[SyntaxKind2["JSDocSatisfiesTag"] = 342] = "JSDocSatisfiesTag";
  SyntaxKind2[SyntaxKind2["JSDocImportTag"] = 343] = "JSDocImportTag";
  SyntaxKind2[SyntaxKind2["SyntaxList"] = 344] = "SyntaxList";
  SyntaxKind2[SyntaxKind2["JSTypeAliasDeclaration"] = 345] = "JSTypeAliasDeclaration";
  SyntaxKind2[SyntaxKind2["JSImportDeclaration"] = 346] = "JSImportDeclaration";
  SyntaxKind2[SyntaxKind2["NotEmittedStatement"] = 347] = "NotEmittedStatement";
  SyntaxKind2[SyntaxKind2["PartiallyEmittedExpression"] = 348] = "PartiallyEmittedExpression";
  SyntaxKind2[SyntaxKind2["SyntheticReferenceExpression"] = 349] = "SyntheticReferenceExpression";
  SyntaxKind2[SyntaxKind2["NotEmittedTypeElement"] = 350] = "NotEmittedTypeElement";
  SyntaxKind2[SyntaxKind2["Count"] = 351] = "Count";
  SyntaxKind2[SyntaxKind2["FirstAssignment"] = 63] = "FirstAssignment";
  SyntaxKind2[SyntaxKind2["LastAssignment"] = 78] = "LastAssignment";
  SyntaxKind2[SyntaxKind2["FirstCompoundAssignment"] = 64] = "FirstCompoundAssignment";
  SyntaxKind2[SyntaxKind2["LastCompoundAssignment"] = 78] = "LastCompoundAssignment";
  SyntaxKind2[SyntaxKind2["FirstReservedWord"] = 82] = "FirstReservedWord";
  SyntaxKind2[SyntaxKind2["LastReservedWord"] = 117] = "LastReservedWord";
  SyntaxKind2[SyntaxKind2["FirstKeyword"] = 82] = "FirstKeyword";
  SyntaxKind2[SyntaxKind2["LastKeyword"] = 166] = "LastKeyword";
  SyntaxKind2[SyntaxKind2["FirstFutureReservedWord"] = 118] = "FirstFutureReservedWord";
  SyntaxKind2[SyntaxKind2["LastFutureReservedWord"] = 126] = "LastFutureReservedWord";
  SyntaxKind2[SyntaxKind2["FirstTypeNode"] = 183] = "FirstTypeNode";
  SyntaxKind2[SyntaxKind2["LastTypeNode"] = 206] = "LastTypeNode";
  SyntaxKind2[SyntaxKind2["FirstPunctuation"] = 18] = "FirstPunctuation";
  SyntaxKind2[SyntaxKind2["LastPunctuation"] = 78] = "LastPunctuation";
  SyntaxKind2[SyntaxKind2["FirstToken"] = 0] = "FirstToken";
  SyntaxKind2[SyntaxKind2["LastToken"] = 166] = "LastToken";
  SyntaxKind2[SyntaxKind2["FirstLiteralToken"] = 8] = "FirstLiteralToken";
  SyntaxKind2[SyntaxKind2["LastLiteralToken"] = 14] = "LastLiteralToken";
  SyntaxKind2[SyntaxKind2["FirstTemplateToken"] = 14] = "FirstTemplateToken";
  SyntaxKind2[SyntaxKind2["LastTemplateToken"] = 17] = "LastTemplateToken";
  SyntaxKind2[SyntaxKind2["FirstBinaryOperator"] = 29] = "FirstBinaryOperator";
  SyntaxKind2[SyntaxKind2["LastBinaryOperator"] = 78] = "LastBinaryOperator";
  SyntaxKind2[SyntaxKind2["FirstStatement"] = 244] = "FirstStatement";
  SyntaxKind2[SyntaxKind2["LastStatement"] = 260] = "LastStatement";
  SyntaxKind2[SyntaxKind2["FirstNode"] = 167] = "FirstNode";
  SyntaxKind2[SyntaxKind2["FirstJSDocNode"] = 308] = "FirstJSDocNode";
  SyntaxKind2[SyntaxKind2["LastJSDocNode"] = 343] = "LastJSDocNode";
  SyntaxKind2[SyntaxKind2["FirstJSDocTagNode"] = 322] = "FirstJSDocTagNode";
  SyntaxKind2[SyntaxKind2["LastJSDocTagNode"] = 343] = "LastJSDocTagNode";
  SyntaxKind2[SyntaxKind2["FirstContextualKeyword"] = 127] = "FirstContextualKeyword";
  SyntaxKind2[SyntaxKind2["LastContextualKeyword"] = 166] = "LastContextualKeyword";
  SyntaxKind2[SyntaxKind2["LastUnaryOperator"] = 54] = "LastUnaryOperator";
  SyntaxKind2[SyntaxKind2["FirstTriviaToken"] = 2] = "FirstTriviaToken";
  SyntaxKind2[SyntaxKind2["LastTriviaToken"] = 6] = "LastTriviaToken";
})(SyntaxKind || (SyntaxKind = {}));

// packages/typescript-hooks/node_modules/typescript/dist/ast/is.generated.js
function isToken(node) {
  return isTokenKind(node.kind);
}
isToken.Handle = isToken;
function isIdentifier(node) {
  return node.kind === SyntaxKind.Identifier;
}
isIdentifier.Handle = isIdentifier;
function isPrivateIdentifier(node) {
  return node.kind === SyntaxKind.PrivateIdentifier;
}
isPrivateIdentifier.Handle = isPrivateIdentifier;
function isQualifiedName(node) {
  return node.kind === SyntaxKind.QualifiedName;
}
isQualifiedName.Handle = isQualifiedName;
function isComputedPropertyName(node) {
  return node.kind === SyntaxKind.ComputedPropertyName;
}
isComputedPropertyName.Handle = isComputedPropertyName;
function isDecorator(node) {
  return node.kind === SyntaxKind.Decorator;
}
isDecorator.Handle = isDecorator;
function isEmptyStatement(node) {
  return node.kind === SyntaxKind.EmptyStatement;
}
isEmptyStatement.Handle = isEmptyStatement;
function isIfStatement(node) {
  return node.kind === SyntaxKind.IfStatement;
}
isIfStatement.Handle = isIfStatement;
function isDoStatement(node) {
  return node.kind === SyntaxKind.DoStatement;
}
isDoStatement.Handle = isDoStatement;
function isWhileStatement(node) {
  return node.kind === SyntaxKind.WhileStatement;
}
isWhileStatement.Handle = isWhileStatement;
function isForStatement(node) {
  return node.kind === SyntaxKind.ForStatement;
}
isForStatement.Handle = isForStatement;
function isBreakStatement(node) {
  return node.kind === SyntaxKind.BreakStatement;
}
isBreakStatement.Handle = isBreakStatement;
function isContinueStatement(node) {
  return node.kind === SyntaxKind.ContinueStatement;
}
isContinueStatement.Handle = isContinueStatement;
function isReturnStatement(node) {
  return node.kind === SyntaxKind.ReturnStatement;
}
isReturnStatement.Handle = isReturnStatement;
function isWithStatement(node) {
  return node.kind === SyntaxKind.WithStatement;
}
isWithStatement.Handle = isWithStatement;
function isSwitchStatement(node) {
  return node.kind === SyntaxKind.SwitchStatement;
}
isSwitchStatement.Handle = isSwitchStatement;
function isCaseBlock(node) {
  return node.kind === SyntaxKind.CaseBlock;
}
isCaseBlock.Handle = isCaseBlock;
function isCaseClause(node) {
  return node.kind === SyntaxKind.CaseClause;
}
isCaseClause.Handle = isCaseClause;
function isDefaultClause(node) {
  return node.kind === SyntaxKind.DefaultClause;
}
isDefaultClause.Handle = isDefaultClause;
function isThrowStatement(node) {
  return node.kind === SyntaxKind.ThrowStatement;
}
isThrowStatement.Handle = isThrowStatement;
function isTryStatement(node) {
  return node.kind === SyntaxKind.TryStatement;
}
isTryStatement.Handle = isTryStatement;
function isCatchClause(node) {
  return node.kind === SyntaxKind.CatchClause;
}
isCatchClause.Handle = isCatchClause;
function isDebuggerStatement(node) {
  return node.kind === SyntaxKind.DebuggerStatement;
}
isDebuggerStatement.Handle = isDebuggerStatement;
function isLabeledStatement(node) {
  return node.kind === SyntaxKind.LabeledStatement;
}
isLabeledStatement.Handle = isLabeledStatement;
function isExpressionStatement(node) {
  return node.kind === SyntaxKind.ExpressionStatement;
}
isExpressionStatement.Handle = isExpressionStatement;
function isBlock(node) {
  return node.kind === SyntaxKind.Block;
}
isBlock.Handle = isBlock;
function isVariableStatement(node) {
  return node.kind === SyntaxKind.VariableStatement;
}
isVariableStatement.Handle = isVariableStatement;
function isVariableDeclaration(node) {
  return node.kind === SyntaxKind.VariableDeclaration;
}
isVariableDeclaration.Handle = isVariableDeclaration;
function isVariableDeclarationList(node) {
  return node.kind === SyntaxKind.VariableDeclarationList;
}
isVariableDeclarationList.Handle = isVariableDeclarationList;
function isParameterDeclaration(node) {
  return node.kind === SyntaxKind.Parameter;
}
isParameterDeclaration.Handle = isParameterDeclaration;
function isBindingElement(node) {
  return node.kind === SyntaxKind.BindingElement;
}
isBindingElement.Handle = isBindingElement;
function isMissingDeclaration(node) {
  return node.kind === SyntaxKind.MissingDeclaration;
}
isMissingDeclaration.Handle = isMissingDeclaration;
function isFunctionDeclaration(node) {
  return node.kind === SyntaxKind.FunctionDeclaration;
}
isFunctionDeclaration.Handle = isFunctionDeclaration;
function isClassDeclaration(node) {
  return node.kind === SyntaxKind.ClassDeclaration;
}
isClassDeclaration.Handle = isClassDeclaration;
function isClassExpression(node) {
  return node.kind === SyntaxKind.ClassExpression;
}
isClassExpression.Handle = isClassExpression;
function isHeritageClause(node) {
  return node.kind === SyntaxKind.HeritageClause;
}
isHeritageClause.Handle = isHeritageClause;
function isInterfaceDeclaration(node) {
  return node.kind === SyntaxKind.InterfaceDeclaration;
}
isInterfaceDeclaration.Handle = isInterfaceDeclaration;
function isTypeAliasDeclaration(node) {
  switch (node.kind) {
    case SyntaxKind.TypeAliasDeclaration:
    case SyntaxKind.JSTypeAliasDeclaration:
      return true;
    default:
      return false;
  }
}
isTypeAliasDeclaration.Handle = isTypeAliasDeclaration;
function isEnumMember(node) {
  return node.kind === SyntaxKind.EnumMember;
}
isEnumMember.Handle = isEnumMember;
function isEnumDeclaration(node) {
  return node.kind === SyntaxKind.EnumDeclaration;
}
isEnumDeclaration.Handle = isEnumDeclaration;
function isModuleBlock(node) {
  return node.kind === SyntaxKind.ModuleBlock;
}
isModuleBlock.Handle = isModuleBlock;
function isNotEmittedStatement(node) {
  return node.kind === SyntaxKind.NotEmittedStatement;
}
isNotEmittedStatement.Handle = isNotEmittedStatement;
function isNotEmittedTypeElement(node) {
  return node.kind === SyntaxKind.NotEmittedTypeElement;
}
isNotEmittedTypeElement.Handle = isNotEmittedTypeElement;
function isImportDeclaration(node) {
  switch (node.kind) {
    case SyntaxKind.ImportDeclaration:
    case SyntaxKind.JSImportDeclaration:
      return true;
    default:
      return false;
  }
}
isImportDeclaration.Handle = isImportDeclaration;
function isExternalModuleReference(node) {
  return node.kind === SyntaxKind.ExternalModuleReference;
}
isExternalModuleReference.Handle = isExternalModuleReference;
function isNamespaceImport(node) {
  return node.kind === SyntaxKind.NamespaceImport;
}
isNamespaceImport.Handle = isNamespaceImport;
function isNamedImports(node) {
  return node.kind === SyntaxKind.NamedImports;
}
isNamedImports.Handle = isNamedImports;
function isExportAssignment(node) {
  return node.kind === SyntaxKind.ExportAssignment;
}
isExportAssignment.Handle = isExportAssignment;
function isNamespaceExportDeclaration(node) {
  return node.kind === SyntaxKind.NamespaceExportDeclaration;
}
isNamespaceExportDeclaration.Handle = isNamespaceExportDeclaration;
function isNamespaceExport(node) {
  return node.kind === SyntaxKind.NamespaceExport;
}
isNamespaceExport.Handle = isNamespaceExport;
function isNamedExports(node) {
  return node.kind === SyntaxKind.NamedExports;
}
isNamedExports.Handle = isNamedExports;
function isExportSpecifier(node) {
  return node.kind === SyntaxKind.ExportSpecifier;
}
isExportSpecifier.Handle = isExportSpecifier;
function isCallSignatureDeclaration(node) {
  return node.kind === SyntaxKind.CallSignature;
}
isCallSignatureDeclaration.Handle = isCallSignatureDeclaration;
function isConstructSignatureDeclaration(node) {
  return node.kind === SyntaxKind.ConstructSignature;
}
isConstructSignatureDeclaration.Handle = isConstructSignatureDeclaration;
function isConstructorDeclaration(node) {
  return node.kind === SyntaxKind.Constructor;
}
isConstructorDeclaration.Handle = isConstructorDeclaration;
function isGetAccessorDeclaration(node) {
  return node.kind === SyntaxKind.GetAccessor;
}
isGetAccessorDeclaration.Handle = isGetAccessorDeclaration;
function isSetAccessorDeclaration(node) {
  return node.kind === SyntaxKind.SetAccessor;
}
isSetAccessorDeclaration.Handle = isSetAccessorDeclaration;
function isIndexSignatureDeclaration(node) {
  return node.kind === SyntaxKind.IndexSignature;
}
isIndexSignatureDeclaration.Handle = isIndexSignatureDeclaration;
function isMethodSignatureDeclaration(node) {
  return node.kind === SyntaxKind.MethodSignature;
}
isMethodSignatureDeclaration.Handle = isMethodSignatureDeclaration;
function isMethodDeclaration(node) {
  return node.kind === SyntaxKind.MethodDeclaration;
}
isMethodDeclaration.Handle = isMethodDeclaration;
function isPropertySignatureDeclaration(node) {
  return node.kind === SyntaxKind.PropertySignature;
}
isPropertySignatureDeclaration.Handle = isPropertySignatureDeclaration;
function isPropertyDeclaration(node) {
  return node.kind === SyntaxKind.PropertyDeclaration;
}
isPropertyDeclaration.Handle = isPropertyDeclaration;
function isSemicolonClassElement(node) {
  return node.kind === SyntaxKind.SemicolonClassElement;
}
isSemicolonClassElement.Handle = isSemicolonClassElement;
function isClassStaticBlockDeclaration(node) {
  return node.kind === SyntaxKind.ClassStaticBlockDeclaration;
}
isClassStaticBlockDeclaration.Handle = isClassStaticBlockDeclaration;
function isOmittedExpression(node) {
  return node.kind === SyntaxKind.OmittedExpression;
}
isOmittedExpression.Handle = isOmittedExpression;
function isKeywordExpression(node) {
  return isKeywordExpressionKind(node.kind);
}
isKeywordExpression.Handle = isKeywordExpression;
function isStringLiteral(node) {
  return node.kind === SyntaxKind.StringLiteral;
}
isStringLiteral.Handle = isStringLiteral;
function isNumericLiteral(node) {
  return node.kind === SyntaxKind.NumericLiteral;
}
isNumericLiteral.Handle = isNumericLiteral;
function isBigIntLiteral(node) {
  return node.kind === SyntaxKind.BigIntLiteral;
}
isBigIntLiteral.Handle = isBigIntLiteral;
function isRegularExpressionLiteral(node) {
  return node.kind === SyntaxKind.RegularExpressionLiteral;
}
isRegularExpressionLiteral.Handle = isRegularExpressionLiteral;
function isNoSubstitutionTemplateLiteral(node) {
  return node.kind === SyntaxKind.NoSubstitutionTemplateLiteral;
}
isNoSubstitutionTemplateLiteral.Handle = isNoSubstitutionTemplateLiteral;
function isBinaryExpression(node) {
  return node.kind === SyntaxKind.BinaryExpression;
}
isBinaryExpression.Handle = isBinaryExpression;
function isPrefixUnaryExpression(node) {
  return node.kind === SyntaxKind.PrefixUnaryExpression;
}
isPrefixUnaryExpression.Handle = isPrefixUnaryExpression;
function isPostfixUnaryExpression(node) {
  return node.kind === SyntaxKind.PostfixUnaryExpression;
}
isPostfixUnaryExpression.Handle = isPostfixUnaryExpression;
function isYieldExpression(node) {
  return node.kind === SyntaxKind.YieldExpression;
}
isYieldExpression.Handle = isYieldExpression;
function isArrowFunction(node) {
  return node.kind === SyntaxKind.ArrowFunction;
}
isArrowFunction.Handle = isArrowFunction;
function isFunctionExpression(node) {
  return node.kind === SyntaxKind.FunctionExpression;
}
isFunctionExpression.Handle = isFunctionExpression;
function isAsExpression(node) {
  return node.kind === SyntaxKind.AsExpression;
}
isAsExpression.Handle = isAsExpression;
function isSatisfiesExpression(node) {
  return node.kind === SyntaxKind.SatisfiesExpression;
}
isSatisfiesExpression.Handle = isSatisfiesExpression;
function isConditionalExpression(node) {
  return node.kind === SyntaxKind.ConditionalExpression;
}
isConditionalExpression.Handle = isConditionalExpression;
function isPropertyAccessExpression(node) {
  return node.kind === SyntaxKind.PropertyAccessExpression;
}
isPropertyAccessExpression.Handle = isPropertyAccessExpression;
function isElementAccessExpression(node) {
  return node.kind === SyntaxKind.ElementAccessExpression;
}
isElementAccessExpression.Handle = isElementAccessExpression;
function isCallExpression(node) {
  return node.kind === SyntaxKind.CallExpression;
}
isCallExpression.Handle = isCallExpression;
function isNewExpression(node) {
  return node.kind === SyntaxKind.NewExpression;
}
isNewExpression.Handle = isNewExpression;
function isMetaProperty(node) {
  return node.kind === SyntaxKind.MetaProperty;
}
isMetaProperty.Handle = isMetaProperty;
function isNonNullExpression(node) {
  return node.kind === SyntaxKind.NonNullExpression;
}
isNonNullExpression.Handle = isNonNullExpression;
function isSpreadElement(node) {
  return node.kind === SyntaxKind.SpreadElement;
}
isSpreadElement.Handle = isSpreadElement;
function isTemplateExpression(node) {
  return node.kind === SyntaxKind.TemplateExpression;
}
isTemplateExpression.Handle = isTemplateExpression;
function isTemplateSpan(node) {
  return node.kind === SyntaxKind.TemplateSpan;
}
isTemplateSpan.Handle = isTemplateSpan;
function isTaggedTemplateExpression(node) {
  return node.kind === SyntaxKind.TaggedTemplateExpression;
}
isTaggedTemplateExpression.Handle = isTaggedTemplateExpression;
function isParenthesizedExpression(node) {
  return node.kind === SyntaxKind.ParenthesizedExpression;
}
isParenthesizedExpression.Handle = isParenthesizedExpression;
function isArrayLiteralExpression(node) {
  return node.kind === SyntaxKind.ArrayLiteralExpression;
}
isArrayLiteralExpression.Handle = isArrayLiteralExpression;
function isObjectLiteralExpression(node) {
  return node.kind === SyntaxKind.ObjectLiteralExpression;
}
isObjectLiteralExpression.Handle = isObjectLiteralExpression;
function isSpreadAssignment(node) {
  return node.kind === SyntaxKind.SpreadAssignment;
}
isSpreadAssignment.Handle = isSpreadAssignment;
function isPropertyAssignment(node) {
  return node.kind === SyntaxKind.PropertyAssignment;
}
isPropertyAssignment.Handle = isPropertyAssignment;
function isShorthandPropertyAssignment(node) {
  return node.kind === SyntaxKind.ShorthandPropertyAssignment;
}
isShorthandPropertyAssignment.Handle = isShorthandPropertyAssignment;
function isDeleteExpression(node) {
  return node.kind === SyntaxKind.DeleteExpression;
}
isDeleteExpression.Handle = isDeleteExpression;
function isTypeOfExpression(node) {
  return node.kind === SyntaxKind.TypeOfExpression;
}
isTypeOfExpression.Handle = isTypeOfExpression;
function isVoidExpression(node) {
  return node.kind === SyntaxKind.VoidExpression;
}
isVoidExpression.Handle = isVoidExpression;
function isAwaitExpression(node) {
  return node.kind === SyntaxKind.AwaitExpression;
}
isAwaitExpression.Handle = isAwaitExpression;
function isTypeAssertion(node) {
  return node.kind === SyntaxKind.TypeAssertionExpression;
}
isTypeAssertion.Handle = isTypeAssertion;
function isKeywordTypeNode(node) {
  return isKeywordTypeKind(node.kind);
}
isKeywordTypeNode.Handle = isKeywordTypeNode;
function isUnionTypeNode(node) {
  return node.kind === SyntaxKind.UnionType;
}
isUnionTypeNode.Handle = isUnionTypeNode;
function isIntersectionTypeNode(node) {
  return node.kind === SyntaxKind.IntersectionType;
}
isIntersectionTypeNode.Handle = isIntersectionTypeNode;
function isConditionalTypeNode(node) {
  return node.kind === SyntaxKind.ConditionalType;
}
isConditionalTypeNode.Handle = isConditionalTypeNode;
function isTypeOperatorNode(node) {
  return node.kind === SyntaxKind.TypeOperator;
}
isTypeOperatorNode.Handle = isTypeOperatorNode;
function isInferTypeNode(node) {
  return node.kind === SyntaxKind.InferType;
}
isInferTypeNode.Handle = isInferTypeNode;
function isArrayTypeNode(node) {
  return node.kind === SyntaxKind.ArrayType;
}
isArrayTypeNode.Handle = isArrayTypeNode;
function isIndexedAccessTypeNode(node) {
  return node.kind === SyntaxKind.IndexedAccessType;
}
isIndexedAccessTypeNode.Handle = isIndexedAccessTypeNode;
function isTypeReferenceNode(node) {
  return node.kind === SyntaxKind.TypeReference;
}
isTypeReferenceNode.Handle = isTypeReferenceNode;
function isExpressionWithTypeArguments(node) {
  return node.kind === SyntaxKind.ExpressionWithTypeArguments;
}
isExpressionWithTypeArguments.Handle = isExpressionWithTypeArguments;
function isLiteralTypeNode(node) {
  return node.kind === SyntaxKind.LiteralType;
}
isLiteralTypeNode.Handle = isLiteralTypeNode;
function isThisTypeNode(node) {
  return node.kind === SyntaxKind.ThisType;
}
isThisTypeNode.Handle = isThisTypeNode;
function isTypePredicateNode(node) {
  return node.kind === SyntaxKind.TypePredicate;
}
isTypePredicateNode.Handle = isTypePredicateNode;
function isImportAttribute(node) {
  return node.kind === SyntaxKind.ImportAttribute;
}
isImportAttribute.Handle = isImportAttribute;
function isImportAttributes(node) {
  return node.kind === SyntaxKind.ImportAttributes;
}
isImportAttributes.Handle = isImportAttributes;
function isTypeQueryNode(node) {
  return node.kind === SyntaxKind.TypeQuery;
}
isTypeQueryNode.Handle = isTypeQueryNode;
function isMappedTypeNode(node) {
  return node.kind === SyntaxKind.MappedType;
}
isMappedTypeNode.Handle = isMappedTypeNode;
function isTypeLiteralNode(node) {
  return node.kind === SyntaxKind.TypeLiteral;
}
isTypeLiteralNode.Handle = isTypeLiteralNode;
function isTupleTypeNode(node) {
  return node.kind === SyntaxKind.TupleType;
}
isTupleTypeNode.Handle = isTupleTypeNode;
function isNamedTupleMember(node) {
  return node.kind === SyntaxKind.NamedTupleMember;
}
isNamedTupleMember.Handle = isNamedTupleMember;
function isOptionalTypeNode(node) {
  return node.kind === SyntaxKind.OptionalType;
}
isOptionalTypeNode.Handle = isOptionalTypeNode;
function isRestTypeNode(node) {
  return node.kind === SyntaxKind.RestType;
}
isRestTypeNode.Handle = isRestTypeNode;
function isParenthesizedTypeNode(node) {
  return node.kind === SyntaxKind.ParenthesizedType;
}
isParenthesizedTypeNode.Handle = isParenthesizedTypeNode;
function isFunctionTypeNode(node) {
  return node.kind === SyntaxKind.FunctionType;
}
isFunctionTypeNode.Handle = isFunctionTypeNode;
function isConstructorTypeNode(node) {
  return node.kind === SyntaxKind.ConstructorType;
}
isConstructorTypeNode.Handle = isConstructorTypeNode;
function isTemplateHead(node) {
  return node.kind === SyntaxKind.TemplateHead;
}
isTemplateHead.Handle = isTemplateHead;
function isTemplateMiddle(node) {
  return node.kind === SyntaxKind.TemplateMiddle;
}
isTemplateMiddle.Handle = isTemplateMiddle;
function isTemplateTail(node) {
  return node.kind === SyntaxKind.TemplateTail;
}
isTemplateTail.Handle = isTemplateTail;
function isTemplateLiteralTypeNode(node) {
  return node.kind === SyntaxKind.TemplateLiteralType;
}
isTemplateLiteralTypeNode.Handle = isTemplateLiteralTypeNode;
function isTemplateLiteralTypeSpan(node) {
  return node.kind === SyntaxKind.TemplateLiteralTypeSpan;
}
isTemplateLiteralTypeSpan.Handle = isTemplateLiteralTypeSpan;
function isSyntheticExpression(node) {
  return node.kind === SyntaxKind.SyntheticExpression;
}
isSyntheticExpression.Handle = isSyntheticExpression;
function isPartiallyEmittedExpression(node) {
  return node.kind === SyntaxKind.PartiallyEmittedExpression;
}
isPartiallyEmittedExpression.Handle = isPartiallyEmittedExpression;
function isJsxElement(node) {
  return node.kind === SyntaxKind.JsxElement;
}
isJsxElement.Handle = isJsxElement;
function isJsxAttributes(node) {
  return node.kind === SyntaxKind.JsxAttributes;
}
isJsxAttributes.Handle = isJsxAttributes;
function isJsxNamespacedName(node) {
  return node.kind === SyntaxKind.JsxNamespacedName;
}
isJsxNamespacedName.Handle = isJsxNamespacedName;
function isJsxOpeningElement(node) {
  return node.kind === SyntaxKind.JsxOpeningElement;
}
isJsxOpeningElement.Handle = isJsxOpeningElement;
function isJsxSelfClosingElement(node) {
  return node.kind === SyntaxKind.JsxSelfClosingElement;
}
isJsxSelfClosingElement.Handle = isJsxSelfClosingElement;
function isJsxFragment(node) {
  return node.kind === SyntaxKind.JsxFragment;
}
isJsxFragment.Handle = isJsxFragment;
function isJsxOpeningFragment(node) {
  return node.kind === SyntaxKind.JsxOpeningFragment;
}
isJsxOpeningFragment.Handle = isJsxOpeningFragment;
function isJsxClosingFragment(node) {
  return node.kind === SyntaxKind.JsxClosingFragment;
}
isJsxClosingFragment.Handle = isJsxClosingFragment;
function isJsxAttribute(node) {
  return node.kind === SyntaxKind.JsxAttribute;
}
isJsxAttribute.Handle = isJsxAttribute;
function isJsxSpreadAttribute(node) {
  return node.kind === SyntaxKind.JsxSpreadAttribute;
}
isJsxSpreadAttribute.Handle = isJsxSpreadAttribute;
function isJsxClosingElement(node) {
  return node.kind === SyntaxKind.JsxClosingElement;
}
isJsxClosingElement.Handle = isJsxClosingElement;
function isJsxExpression(node) {
  return node.kind === SyntaxKind.JsxExpression;
}
isJsxExpression.Handle = isJsxExpression;
function isJsxText(node) {
  return node.kind === SyntaxKind.JsxText;
}
isJsxText.Handle = isJsxText;
function isSyntaxList(node) {
  return node.kind === SyntaxKind.SyntaxList;
}
isSyntaxList.Handle = isSyntaxList;
function isJSDoc(node) {
  return node.kind === SyntaxKind.JSDoc;
}
isJSDoc.Handle = isJSDoc;
function isJSDocTypeExpression(node) {
  return node.kind === SyntaxKind.JSDocTypeExpression;
}
isJSDocTypeExpression.Handle = isJSDocTypeExpression;
function isJSDocNonNullableType(node) {
  return node.kind === SyntaxKind.JSDocNonNullableType;
}
isJSDocNonNullableType.Handle = isJSDocNonNullableType;
function isJSDocNullableType(node) {
  return node.kind === SyntaxKind.JSDocNullableType;
}
isJSDocNullableType.Handle = isJSDocNullableType;
function isJSDocAllType(node) {
  return node.kind === SyntaxKind.JSDocAllType;
}
isJSDocAllType.Handle = isJSDocAllType;
function isJSDocVariadicType(node) {
  return node.kind === SyntaxKind.JSDocVariadicType;
}
isJSDocVariadicType.Handle = isJSDocVariadicType;
function isJSDocOptionalType(node) {
  return node.kind === SyntaxKind.JSDocOptionalType;
}
isJSDocOptionalType.Handle = isJSDocOptionalType;
function isJSDocTypeTag(node) {
  return node.kind === SyntaxKind.JSDocTypeTag;
}
isJSDocTypeTag.Handle = isJSDocTypeTag;
function isJSDocUnknownTag(node) {
  return node.kind === SyntaxKind.JSDocUnknownTag;
}
isJSDocUnknownTag.Handle = isJSDocUnknownTag;
function isJSDocTemplateTag(node) {
  return node.kind === SyntaxKind.JSDocTemplateTag;
}
isJSDocTemplateTag.Handle = isJSDocTemplateTag;
function isJSDocReturnTag(node) {
  return node.kind === SyntaxKind.JSDocReturnTag;
}
isJSDocReturnTag.Handle = isJSDocReturnTag;
function isJSDocPublicTag(node) {
  return node.kind === SyntaxKind.JSDocPublicTag;
}
isJSDocPublicTag.Handle = isJSDocPublicTag;
function isJSDocPrivateTag(node) {
  return node.kind === SyntaxKind.JSDocPrivateTag;
}
isJSDocPrivateTag.Handle = isJSDocPrivateTag;
function isJSDocProtectedTag(node) {
  return node.kind === SyntaxKind.JSDocProtectedTag;
}
isJSDocProtectedTag.Handle = isJSDocProtectedTag;
function isJSDocReadonlyTag(node) {
  return node.kind === SyntaxKind.JSDocReadonlyTag;
}
isJSDocReadonlyTag.Handle = isJSDocReadonlyTag;
function isJSDocOverrideTag(node) {
  return node.kind === SyntaxKind.JSDocOverrideTag;
}
isJSDocOverrideTag.Handle = isJSDocOverrideTag;
function isJSDocDeprecatedTag(node) {
  return node.kind === SyntaxKind.JSDocDeprecatedTag;
}
isJSDocDeprecatedTag.Handle = isJSDocDeprecatedTag;
function isJSDocSeeTag(node) {
  return node.kind === SyntaxKind.JSDocSeeTag;
}
isJSDocSeeTag.Handle = isJSDocSeeTag;
function isJSDocImplementsTag(node) {
  return node.kind === SyntaxKind.JSDocImplementsTag;
}
isJSDocImplementsTag.Handle = isJSDocImplementsTag;
function isJSDocAugmentsTag(node) {
  return node.kind === SyntaxKind.JSDocAugmentsTag;
}
isJSDocAugmentsTag.Handle = isJSDocAugmentsTag;
function isJSDocSatisfiesTag(node) {
  return node.kind === SyntaxKind.JSDocSatisfiesTag;
}
isJSDocSatisfiesTag.Handle = isJSDocSatisfiesTag;
function isJSDocThrowsTag(node) {
  return node.kind === SyntaxKind.JSDocThrowsTag;
}
isJSDocThrowsTag.Handle = isJSDocThrowsTag;
function isJSDocThisTag(node) {
  return node.kind === SyntaxKind.JSDocThisTag;
}
isJSDocThisTag.Handle = isJSDocThisTag;
function isJSDocImportTag(node) {
  return node.kind === SyntaxKind.JSDocImportTag;
}
isJSDocImportTag.Handle = isJSDocImportTag;
function isJSDocCallbackTag(node) {
  return node.kind === SyntaxKind.JSDocCallbackTag;
}
isJSDocCallbackTag.Handle = isJSDocCallbackTag;
function isJSDocOverloadTag(node) {
  return node.kind === SyntaxKind.JSDocOverloadTag;
}
isJSDocOverloadTag.Handle = isJSDocOverloadTag;
function isJSDocTypedefTag(node) {
  return node.kind === SyntaxKind.JSDocTypedefTag;
}
isJSDocTypedefTag.Handle = isJSDocTypedefTag;
function isJSDocSignature(node) {
  return node.kind === SyntaxKind.JSDocSignature;
}
isJSDocSignature.Handle = isJSDocSignature;
function isJSDocNameReference(node) {
  return node.kind === SyntaxKind.JSDocNameReference;
}
isJSDocNameReference.Handle = isJSDocNameReference;
function isSourceFile(node) {
  return node.kind === SyntaxKind.SourceFile;
}
isSourceFile.Handle = isSourceFile;
function isModuleDeclaration(node) {
  return node.kind === SyntaxKind.ModuleDeclaration;
}
isModuleDeclaration.Handle = isModuleDeclaration;
function isImportEqualsDeclaration(node) {
  return node.kind === SyntaxKind.ImportEqualsDeclaration;
}
isImportEqualsDeclaration.Handle = isImportEqualsDeclaration;
function isExportDeclaration(node) {
  return node.kind === SyntaxKind.ExportDeclaration;
}
isExportDeclaration.Handle = isExportDeclaration;
function isImportTypeNode(node) {
  return node.kind === SyntaxKind.ImportType;
}
isImportTypeNode.Handle = isImportTypeNode;
function isImportClause(node) {
  return node.kind === SyntaxKind.ImportClause;
}
isImportClause.Handle = isImportClause;
function isImportSpecifier(node) {
  return node.kind === SyntaxKind.ImportSpecifier;
}
isImportSpecifier.Handle = isImportSpecifier;
function isJSDocText(node) {
  return node.kind === SyntaxKind.JSDocText;
}
isJSDocText.Handle = isJSDocText;
function isJSDocLink(node) {
  return node.kind === SyntaxKind.JSDocLink;
}
isJSDocLink.Handle = isJSDocLink;
function isJSDocLinkPlain(node) {
  return node.kind === SyntaxKind.JSDocLinkPlain;
}
isJSDocLinkPlain.Handle = isJSDocLinkPlain;
function isJSDocLinkCode(node) {
  return node.kind === SyntaxKind.JSDocLinkCode;
}
isJSDocLinkCode.Handle = isJSDocLinkCode;
function isTypeParameterDeclaration(node) {
  return node.kind === SyntaxKind.TypeParameter;
}
isTypeParameterDeclaration.Handle = isTypeParameterDeclaration;
function isSyntheticReferenceExpression(node) {
  return node.kind === SyntaxKind.SyntheticReferenceExpression;
}
isSyntheticReferenceExpression.Handle = isSyntheticReferenceExpression;
function isJSDocTypeLiteral(node) {
  return node.kind === SyntaxKind.JSDocTypeLiteral;
}
isJSDocTypeLiteral.Handle = isJSDocTypeLiteral;
function isForInStatement(node) {
  return node.kind === SyntaxKind.ForInStatement;
}
isForInStatement.Handle = isForInStatement;
function isForOfStatement(node) {
  return node.kind === SyntaxKind.ForOfStatement;
}
isForOfStatement.Handle = isForOfStatement;
function isObjectBindingPattern(node) {
  return node.kind === SyntaxKind.ObjectBindingPattern;
}
isObjectBindingPattern.Handle = isObjectBindingPattern;
function isArrayBindingPattern(node) {
  return node.kind === SyntaxKind.ArrayBindingPattern;
}
isArrayBindingPattern.Handle = isArrayBindingPattern;
function isJSDocParameterTag(node) {
  return node.kind === SyntaxKind.JSDocParameterTag;
}
isJSDocParameterTag.Handle = isJSDocParameterTag;
function isJSDocPropertyTag(node) {
  return node.kind === SyntaxKind.JSDocPropertyTag;
}
isJSDocPropertyTag.Handle = isJSDocPropertyTag;
function isHeritageClauseElement(node) {
  return node.kind === SyntaxKind.ExpressionWithTypeArguments || node.kind === SyntaxKind.TypeReference;
}
isHeritageClauseElement.Handle = isHeritageClauseElement;
function isAccessExpression(node) {
  return node.kind === SyntaxKind.PropertyAccessExpression || node.kind === SyntaxKind.ElementAccessExpression;
}
isAccessExpression.Handle = isAccessExpression;
function isDeclarationName(node) {
  const kind = node.kind;
  return kind === SyntaxKind.Identifier || kind === SyntaxKind.PrivateIdentifier || kind === SyntaxKind.StringLiteral || kind === SyntaxKind.NumericLiteral || kind === SyntaxKind.BigIntLiteral || kind === SyntaxKind.NoSubstitutionTemplateLiteral || kind === SyntaxKind.ComputedPropertyName || kind === SyntaxKind.ObjectBindingPattern || kind === SyntaxKind.ArrayBindingPattern || kind === SyntaxKind.PropertyAccessExpression || kind === SyntaxKind.ElementAccessExpression;
}
isDeclarationName.Handle = isDeclarationName;
function isModuleName(node) {
  return node.kind === SyntaxKind.Identifier || node.kind === SyntaxKind.StringLiteral;
}
isModuleName.Handle = isModuleName;
function isModuleExportName(node) {
  return node.kind === SyntaxKind.Identifier || node.kind === SyntaxKind.StringLiteral;
}
isModuleExportName.Handle = isModuleExportName;
function isPropertyName(node) {
  const kind = node.kind;
  return kind === SyntaxKind.Identifier || kind === SyntaxKind.StringLiteral || kind === SyntaxKind.NoSubstitutionTemplateLiteral || kind === SyntaxKind.NumericLiteral || kind === SyntaxKind.ComputedPropertyName || kind === SyntaxKind.PrivateIdentifier || kind === SyntaxKind.BigIntLiteral;
}
isPropertyName.Handle = isPropertyName;
function isModuleBody(node) {
  return node.kind === SyntaxKind.ModuleBlock || node.kind === SyntaxKind.ModuleDeclaration || node.kind === SyntaxKind.Identifier;
}
isModuleBody.Handle = isModuleBody;
function isJSDocFullName(node) {
  return node.kind === SyntaxKind.Identifier || node.kind === SyntaxKind.ModuleDeclaration;
}
isJSDocFullName.Handle = isJSDocFullName;
function isModuleReference(node) {
  return node.kind === SyntaxKind.Identifier || node.kind === SyntaxKind.QualifiedName || node.kind === SyntaxKind.ExternalModuleReference;
}
isModuleReference.Handle = isModuleReference;
function isNamedImportBindings(node) {
  return node.kind === SyntaxKind.NamespaceImport || node.kind === SyntaxKind.NamedImports;
}
isNamedImportBindings.Handle = isNamedImportBindings;
function isNamedExportBindings(node) {
  return node.kind === SyntaxKind.NamespaceExport || node.kind === SyntaxKind.NamedExports;
}
isNamedExportBindings.Handle = isNamedExportBindings;
function isMemberName(node) {
  return node.kind === SyntaxKind.Identifier || node.kind === SyntaxKind.PrivateIdentifier;
}
isMemberName.Handle = isMemberName;
function isEntityName(node) {
  return node.kind === SyntaxKind.Identifier || node.kind === SyntaxKind.QualifiedName;
}
isEntityName.Handle = isEntityName;
function isBindingName(node) {
  return node.kind === SyntaxKind.Identifier || node.kind === SyntaxKind.ObjectBindingPattern || node.kind === SyntaxKind.ArrayBindingPattern;
}
isBindingName.Handle = isBindingName;
function isModifierLike(node) {
  const kind = node.kind;
  return kind === SyntaxKind.AbstractKeyword || kind === SyntaxKind.AccessorKeyword || kind === SyntaxKind.AsyncKeyword || kind === SyntaxKind.ConstKeyword || kind === SyntaxKind.DeclareKeyword || kind === SyntaxKind.DefaultKeyword || kind === SyntaxKind.ExportKeyword || kind === SyntaxKind.InKeyword || kind === SyntaxKind.PrivateKeyword || kind === SyntaxKind.ProtectedKeyword || kind === SyntaxKind.PublicKeyword || kind === SyntaxKind.ReadonlyKeyword || kind === SyntaxKind.OutKeyword || kind === SyntaxKind.OverrideKeyword || kind === SyntaxKind.StaticKeyword || kind === SyntaxKind.Decorator;
}
isModifierLike.Handle = isModifierLike;
function isJsxChild(node) {
  const kind = node.kind;
  return kind === SyntaxKind.JsxText || kind === SyntaxKind.JsxExpression || kind === SyntaxKind.JsxElement || kind === SyntaxKind.JsxSelfClosingElement || kind === SyntaxKind.JsxFragment;
}
isJsxChild.Handle = isJsxChild;
function isJsxAttributeLike(node) {
  return node.kind === SyntaxKind.JsxAttribute || node.kind === SyntaxKind.JsxSpreadAttribute;
}
isJsxAttributeLike.Handle = isJsxAttributeLike;
function isJsxAttributeName(node) {
  return node.kind === SyntaxKind.Identifier || node.kind === SyntaxKind.JsxNamespacedName;
}
isJsxAttributeName.Handle = isJsxAttributeName;
function isJsxAttributeValue(node) {
  const kind = node.kind;
  return kind === SyntaxKind.StringLiteral || kind === SyntaxKind.JsxExpression || kind === SyntaxKind.JsxElement || kind === SyntaxKind.JsxSelfClosingElement || kind === SyntaxKind.JsxFragment;
}
isJsxAttributeValue.Handle = isJsxAttributeValue;
function isCaseOrDefaultClause(node) {
  return node.kind === SyntaxKind.CaseClause || node.kind === SyntaxKind.DefaultClause;
}
isCaseOrDefaultClause.Handle = isCaseOrDefaultClause;
function isClassLikeDeclaration(node) {
  return node.kind === SyntaxKind.ClassDeclaration || node.kind === SyntaxKind.ClassExpression;
}
isClassLikeDeclaration.Handle = isClassLikeDeclaration;
function isAccessorDeclaration(node) {
  return node.kind === SyntaxKind.GetAccessor || node.kind === SyntaxKind.SetAccessor;
}
isAccessorDeclaration.Handle = isAccessorDeclaration;
function isLiteralLikeNode(node) {
  const kind = node.kind;
  return kind === SyntaxKind.StringLiteral || kind === SyntaxKind.NumericLiteral || kind === SyntaxKind.BigIntLiteral || kind === SyntaxKind.RegularExpressionLiteral || kind === SyntaxKind.TemplateHead || kind === SyntaxKind.TemplateMiddle || kind === SyntaxKind.TemplateTail || kind === SyntaxKind.JsxText;
}
isLiteralLikeNode.Handle = isLiteralLikeNode;
function isLiteralExpression(node) {
  const kind = node.kind;
  return kind === SyntaxKind.StringLiteral || kind === SyntaxKind.NumericLiteral || kind === SyntaxKind.BigIntLiteral || kind === SyntaxKind.RegularExpressionLiteral || kind === SyntaxKind.NoSubstitutionTemplateLiteral;
}
isLiteralExpression.Handle = isLiteralExpression;
function isUnionOrIntersectionTypeNode(node) {
  return node.kind === SyntaxKind.UnionType || node.kind === SyntaxKind.IntersectionType;
}
isUnionOrIntersectionTypeNode.Handle = isUnionOrIntersectionTypeNode;
function isTemplateLiteralLikeNode(node) {
  const kind = node.kind;
  return isPseudoLiteralKind(kind);
}
isTemplateLiteralLikeNode.Handle = isTemplateLiteralLikeNode;
function isTemplateMiddleOrTail(node) {
  return node.kind === SyntaxKind.TemplateMiddle || node.kind === SyntaxKind.TemplateTail;
}
isTemplateMiddleOrTail.Handle = isTemplateMiddleOrTail;
function isTemplateLiteral(node) {
  return node.kind === SyntaxKind.TemplateExpression || node.kind === SyntaxKind.NoSubstitutionTemplateLiteral;
}
isTemplateLiteral.Handle = isTemplateLiteral;
function isTypePredicateParameterName(node) {
  return node.kind === SyntaxKind.Identifier || node.kind === SyntaxKind.ThisType;
}
isTypePredicateParameterName.Handle = isTypePredicateParameterName;
function isImportAttributeName(node) {
  return node.kind === SyntaxKind.Identifier || node.kind === SyntaxKind.StringLiteral;
}
isImportAttributeName.Handle = isImportAttributeName;
function isJSDocComment(node) {
  const kind = node.kind;
  return kind === SyntaxKind.JSDocText || kind === SyntaxKind.JSDocLink || kind === SyntaxKind.JSDocLinkCode || kind === SyntaxKind.JSDocLinkPlain;
}
isJSDocComment.Handle = isJSDocComment;
function isSignatureDeclaration(node) {
  const kind = node.kind;
  return kind === SyntaxKind.CallSignature || kind === SyntaxKind.ConstructSignature || kind === SyntaxKind.MethodSignature || kind === SyntaxKind.IndexSignature || kind === SyntaxKind.FunctionType || kind === SyntaxKind.ConstructorType || kind === SyntaxKind.FunctionDeclaration || kind === SyntaxKind.MethodDeclaration || kind === SyntaxKind.Constructor || kind === SyntaxKind.GetAccessor || kind === SyntaxKind.SetAccessor || kind === SyntaxKind.FunctionExpression || kind === SyntaxKind.ArrowFunction;
}
isSignatureDeclaration.Handle = isSignatureDeclaration;
function isStringLiteralLikeNode(node) {
  return node.kind === SyntaxKind.StringLiteral || node.kind === SyntaxKind.NoSubstitutionTemplateLiteral;
}
isStringLiteralLikeNode.Handle = isStringLiteralLikeNode;
function isNumericOrStringLikeLiteral(node) {
  return node.kind === SyntaxKind.StringLiteral || node.kind === SyntaxKind.NoSubstitutionTemplateLiteral || node.kind === SyntaxKind.NumericLiteral;
}
isNumericOrStringLikeLiteral.Handle = isNumericOrStringLikeLiteral;
function isObjectLiteralLikeNode(node) {
  return node.kind === SyntaxKind.ObjectLiteralExpression || node.kind === SyntaxKind.ObjectBindingPattern;
}
isObjectLiteralLikeNode.Handle = isObjectLiteralLikeNode;
function isObjectTypeDeclaration(node) {
  const kind = node.kind;
  return kind === SyntaxKind.ClassDeclaration || kind === SyntaxKind.ClassExpression || kind === SyntaxKind.InterfaceDeclaration || kind === SyntaxKind.TypeLiteral;
}
isObjectTypeDeclaration.Handle = isObjectTypeDeclaration;
function isJsxOpeningLikeElement(node) {
  return node.kind === SyntaxKind.JsxOpeningElement || node.kind === SyntaxKind.JsxSelfClosingElement;
}
isJsxOpeningLikeElement.Handle = isJsxOpeningLikeElement;
function isNamedImportsOrExports(node) {
  return node.kind === SyntaxKind.NamedImports || node.kind === SyntaxKind.NamedExports;
}
isNamedImportsOrExports.Handle = isNamedImportsOrExports;
function isBreakOrContinueStatement(node) {
  return node.kind === SyntaxKind.BreakStatement || node.kind === SyntaxKind.ContinueStatement;
}
isBreakOrContinueStatement.Handle = isBreakOrContinueStatement;
function isCallLikeExpression(node) {
  const kind = node.kind;
  return kind === SyntaxKind.CallExpression || kind === SyntaxKind.NewExpression || kind === SyntaxKind.TaggedTemplateExpression || kind === SyntaxKind.Decorator || kind === SyntaxKind.JsxOpeningElement || kind === SyntaxKind.JsxSelfClosingElement || kind === SyntaxKind.BinaryExpression;
}
isCallLikeExpression.Handle = isCallLikeExpression;
function isFunctionLikeDeclaration(node) {
  const kind = node.kind;
  return kind === SyntaxKind.FunctionDeclaration || kind === SyntaxKind.MethodDeclaration || kind === SyntaxKind.GetAccessor || kind === SyntaxKind.SetAccessor || kind === SyntaxKind.Constructor || kind === SyntaxKind.FunctionExpression || kind === SyntaxKind.ArrowFunction;
}
isFunctionLikeDeclaration.Handle = isFunctionLikeDeclaration;
function isVariableOrParameterDeclaration(node) {
  return node.kind === SyntaxKind.VariableDeclaration || node.kind === SyntaxKind.Parameter;
}
isVariableOrParameterDeclaration.Handle = isVariableOrParameterDeclaration;
function isVariableOrPropertyDeclaration(node) {
  return node.kind === SyntaxKind.VariableDeclaration || node.kind === SyntaxKind.PropertyDeclaration;
}
isVariableOrPropertyDeclaration.Handle = isVariableOrPropertyDeclaration;
function isCallOrNewExpression(node) {
  return node.kind === SyntaxKind.CallExpression || node.kind === SyntaxKind.NewExpression;
}
isCallOrNewExpression.Handle = isCallOrNewExpression;
function isImportClauseOrBindingPattern(node) {
  return node.kind === SyntaxKind.ImportClause || node.kind === SyntaxKind.ObjectBindingPattern || node.kind === SyntaxKind.ArrayBindingPattern;
}
isImportClauseOrBindingPattern.Handle = isImportClauseOrBindingPattern;
function isAnyImportSyntax(node) {
  return node.kind === SyntaxKind.ImportDeclaration || node.kind === SyntaxKind.JSImportDeclaration || node.kind === SyntaxKind.ImportEqualsDeclaration;
}
isAnyImportSyntax.Handle = isAnyImportSyntax;
function isArrayBindingElement(node) {
  return node.kind === SyntaxKind.BindingElement || node.kind === SyntaxKind.OmittedExpression;
}
isArrayBindingElement.Handle = isArrayBindingElement;
function isAssertionExpression(node) {
  return node.kind === SyntaxKind.TypeAssertionExpression || node.kind === SyntaxKind.AsExpression;
}
isAssertionExpression.Handle = isAssertionExpression;
function isBooleanLiteral(node) {
  return node.kind === SyntaxKind.TrueKeyword || node.kind === SyntaxKind.FalseKeyword;
}
isBooleanLiteral.Handle = isBooleanLiteral;
function isDestructuringAssignment(node) {
  return node.kind === SyntaxKind.BinaryExpression;
}
isDestructuringAssignment.Handle = isDestructuringAssignment;
function isLiteralToken(node) {
  const kind = node.kind;
  return kind === SyntaxKind.NumericLiteral || kind === SyntaxKind.BigIntLiteral || kind === SyntaxKind.StringLiteral || kind === SyntaxKind.JsxText || kind === SyntaxKind.RegularExpressionLiteral || kind === SyntaxKind.NoSubstitutionTemplateLiteral;
}
isLiteralToken.Handle = isLiteralToken;
function isModifier(node) {
  const kind = node.kind;
  return isModifierKind(kind);
}
isModifier.Handle = isModifier;
function isObjectLiteralElementLike(node) {
  const kind = node.kind;
  return kind === SyntaxKind.PropertyAssignment || kind === SyntaxKind.ShorthandPropertyAssignment || kind === SyntaxKind.SpreadAssignment || kind === SyntaxKind.MethodDeclaration || kind === SyntaxKind.GetAccessor || kind === SyntaxKind.SetAccessor;
}
isObjectLiteralElementLike.Handle = isObjectLiteralElementLike;
function isPropertyNameLiteral(node) {
  return node.kind === SyntaxKind.Identifier || node.kind === SyntaxKind.StringLiteral || node.kind === SyntaxKind.NumericLiteral;
}
isPropertyNameLiteral.Handle = isPropertyNameLiteral;
function isPseudoLiteralToken(node) {
  const kind = node.kind;
  return isPseudoLiteralKind(kind);
}
isPseudoLiteralToken.Handle = isPseudoLiteralToken;
function isTemplateLiteralToken(node) {
  const kind = node.kind;
  return kind === SyntaxKind.NoSubstitutionTemplateLiteral || kind === SyntaxKind.TemplateHead || kind === SyntaxKind.TemplateMiddle || kind === SyntaxKind.TemplateTail;
}
isTemplateLiteralToken.Handle = isTemplateLiteralToken;
function isArrayDestructuringAssignment(node) {
  return node.kind === SyntaxKind.BinaryExpression;
}
isArrayDestructuringAssignment.Handle = isArrayDestructuringAssignment;
function isObjectDestructuringAssignment(node) {
  return node.kind === SyntaxKind.BinaryExpression;
}
isObjectDestructuringAssignment.Handle = isObjectDestructuringAssignment;
function isFunctionBody(node) {
  return node.kind === SyntaxKind.Block;
}
isFunctionBody.Handle = isFunctionBody;
function isPseudoLiteralKind(kind) {
  return kind === SyntaxKind.TemplateHead || kind === SyntaxKind.TemplateMiddle || kind === SyntaxKind.TemplateTail;
}
function isModifierKind(kind) {
  return kind === SyntaxKind.AbstractKeyword || kind === SyntaxKind.AccessorKeyword || kind === SyntaxKind.AsyncKeyword || kind === SyntaxKind.ConstKeyword || kind === SyntaxKind.DeclareKeyword || kind === SyntaxKind.DefaultKeyword || kind === SyntaxKind.ExportKeyword || kind === SyntaxKind.InKeyword || kind === SyntaxKind.PrivateKeyword || kind === SyntaxKind.ProtectedKeyword || kind === SyntaxKind.PublicKeyword || kind === SyntaxKind.ReadonlyKeyword || kind === SyntaxKind.OutKeyword || kind === SyntaxKind.OverrideKeyword || kind === SyntaxKind.StaticKeyword;
}
function isKeywordTypeKind(kind) {
  return kind === SyntaxKind.AnyKeyword || kind === SyntaxKind.BigIntKeyword || kind === SyntaxKind.BooleanKeyword || kind === SyntaxKind.IntrinsicKeyword || kind === SyntaxKind.NeverKeyword || kind === SyntaxKind.NumberKeyword || kind === SyntaxKind.ObjectKeyword || kind === SyntaxKind.StringKeyword || kind === SyntaxKind.SymbolKeyword || kind === SyntaxKind.UndefinedKeyword || kind === SyntaxKind.UnknownKeyword || kind === SyntaxKind.VoidKeyword;
}
function isKeywordExpressionKind(kind) {
  return kind === SyntaxKind.NullKeyword || kind === SyntaxKind.TrueKeyword || kind === SyntaxKind.FalseKeyword || kind === SyntaxKind.ThisKeyword || kind === SyntaxKind.SuperKeyword || kind === SyntaxKind.ImportKeyword;
}
function isAssignmentOperator(kind) {
  return kind === SyntaxKind.EqualsToken || isCompoundAssignmentOperator(kind);
}
function isBinaryOperator(kind) {
  return isAssignmentOperatorOrHigher(kind) || kind === SyntaxKind.CommaToken;
}
function isExponentiationOperator(kind) {
  return kind === SyntaxKind.AsteriskAsteriskToken;
}
function isMultiplicativeOperator(kind) {
  return kind === SyntaxKind.AsteriskToken || kind === SyntaxKind.SlashToken || kind === SyntaxKind.PercentToken;
}
function isMultiplicativeOperatorOrHigher(kind) {
  return isExponentiationOperator(kind) || isMultiplicativeOperator(kind);
}
function isAdditiveOperator(kind) {
  return kind === SyntaxKind.PlusToken || kind === SyntaxKind.MinusToken;
}
function isAdditiveOperatorOrHigher(kind) {
  return isMultiplicativeOperatorOrHigher(kind) || isAdditiveOperator(kind);
}
function isShiftOperator(kind) {
  return kind === SyntaxKind.LessThanLessThanToken || kind === SyntaxKind.GreaterThanGreaterThanToken || kind === SyntaxKind.GreaterThanGreaterThanGreaterThanToken;
}
function isShiftOperatorOrHigher(kind) {
  return isAdditiveOperatorOrHigher(kind) || isShiftOperator(kind);
}
function isRelationalOperator(kind) {
  return kind === SyntaxKind.LessThanToken || kind === SyntaxKind.LessThanEqualsToken || kind === SyntaxKind.GreaterThanToken || kind === SyntaxKind.GreaterThanEqualsToken || kind === SyntaxKind.InstanceOfKeyword || kind === SyntaxKind.InKeyword;
}
function isRelationalOperatorOrHigher(kind) {
  return isShiftOperatorOrHigher(kind) || isRelationalOperator(kind);
}
function isEqualityOperator(kind) {
  return kind === SyntaxKind.EqualsEqualsToken || kind === SyntaxKind.EqualsEqualsEqualsToken || kind === SyntaxKind.ExclamationEqualsEqualsToken || kind === SyntaxKind.ExclamationEqualsToken;
}
function isEqualityOperatorOrHigher(kind) {
  return isRelationalOperatorOrHigher(kind) || isEqualityOperator(kind);
}
function isBitwiseOperator(kind) {
  return kind === SyntaxKind.AmpersandToken || kind === SyntaxKind.BarToken || kind === SyntaxKind.CaretToken;
}
function isBitwiseOperatorOrHigher(kind) {
  return isEqualityOperatorOrHigher(kind) || isBitwiseOperator(kind);
}
function isLogicalOperator(kind) {
  return kind === SyntaxKind.AmpersandAmpersandToken || kind === SyntaxKind.BarBarToken;
}
function isLogicalOperatorOrHigher(kind) {
  return isBitwiseOperatorOrHigher(kind) || isLogicalOperator(kind);
}
function isCompoundAssignmentOperator(kind) {
  return kind === SyntaxKind.PlusEqualsToken || kind === SyntaxKind.MinusEqualsToken || kind === SyntaxKind.AsteriskAsteriskEqualsToken || kind === SyntaxKind.AsteriskEqualsToken || kind === SyntaxKind.SlashEqualsToken || kind === SyntaxKind.PercentEqualsToken || kind === SyntaxKind.AmpersandEqualsToken || kind === SyntaxKind.BarEqualsToken || kind === SyntaxKind.CaretEqualsToken || kind === SyntaxKind.LessThanLessThanEqualsToken || kind === SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken || kind === SyntaxKind.GreaterThanGreaterThanEqualsToken || kind === SyntaxKind.BarBarEqualsToken || kind === SyntaxKind.AmpersandAmpersandEqualsToken || kind === SyntaxKind.QuestionQuestionEqualsToken;
}
function isAssignmentOperatorOrHigher(kind) {
  return kind === SyntaxKind.QuestionQuestionToken || isLogicalOperatorOrHigher(kind) || isAssignmentOperator(kind);
}
function isTokenKind(kind) {
  return kind >= SyntaxKind.FirstToken && kind <= SyntaxKind.LastToken;
}
function isJSDocNodeKind(kind) {
  return kind >= SyntaxKind.FirstJSDocNode && kind <= SyntaxKind.LastJSDocNode;
}
function isEndOfFile(node) {
  return node.kind === SyntaxKind.EndOfFile;
}
isEndOfFile.Handle = isEndOfFile;
function isDotToken(node) {
  return node.kind === SyntaxKind.DotToken;
}
isDotToken.Handle = isDotToken;
function isDotDotDotToken(node) {
  return node.kind === SyntaxKind.DotDotDotToken;
}
isDotDotDotToken.Handle = isDotDotDotToken;
function isQuestionToken(node) {
  return node.kind === SyntaxKind.QuestionToken;
}
isQuestionToken.Handle = isQuestionToken;
function isExclamationToken(node) {
  return node.kind === SyntaxKind.ExclamationToken;
}
isExclamationToken.Handle = isExclamationToken;
function isColonToken(node) {
  return node.kind === SyntaxKind.ColonToken;
}
isColonToken.Handle = isColonToken;
function isEqualsToken(node) {
  return node.kind === SyntaxKind.EqualsToken;
}
isEqualsToken.Handle = isEqualsToken;
function isAsteriskToken(node) {
  return node.kind === SyntaxKind.AsteriskToken;
}
isAsteriskToken.Handle = isAsteriskToken;
function isEqualsGreaterThanToken(node) {
  return node.kind === SyntaxKind.EqualsGreaterThanToken;
}
isEqualsGreaterThanToken.Handle = isEqualsGreaterThanToken;
function isPlusToken(node) {
  return node.kind === SyntaxKind.PlusToken;
}
isPlusToken.Handle = isPlusToken;
function isMinusToken(node) {
  return node.kind === SyntaxKind.MinusToken;
}
isMinusToken.Handle = isMinusToken;
function isQuestionDotToken(node) {
  return node.kind === SyntaxKind.QuestionDotToken;
}
isQuestionDotToken.Handle = isQuestionDotToken;
function isAssertsKeyword(node) {
  return node.kind === SyntaxKind.AssertsKeyword;
}
isAssertsKeyword.Handle = isAssertsKeyword;
function isAssertKeyword(node) {
  return node.kind === SyntaxKind.AssertKeyword;
}
isAssertKeyword.Handle = isAssertKeyword;
function isAwaitKeyword(node) {
  return node.kind === SyntaxKind.AwaitKeyword;
}
isAwaitKeyword.Handle = isAwaitKeyword;
function isCaseKeyword(node) {
  return node.kind === SyntaxKind.CaseKeyword;
}
isCaseKeyword.Handle = isCaseKeyword;
function isAbstractKeyword(node) {
  return node.kind === SyntaxKind.AbstractKeyword;
}
isAbstractKeyword.Handle = isAbstractKeyword;
function isAccessorKeyword(node) {
  return node.kind === SyntaxKind.AccessorKeyword;
}
isAccessorKeyword.Handle = isAccessorKeyword;
function isAsyncKeyword(node) {
  return node.kind === SyntaxKind.AsyncKeyword;
}
isAsyncKeyword.Handle = isAsyncKeyword;
function isConstKeyword(node) {
  return node.kind === SyntaxKind.ConstKeyword;
}
isConstKeyword.Handle = isConstKeyword;
function isDeclareKeyword(node) {
  return node.kind === SyntaxKind.DeclareKeyword;
}
isDeclareKeyword.Handle = isDeclareKeyword;
function isDefaultKeyword(node) {
  return node.kind === SyntaxKind.DefaultKeyword;
}
isDefaultKeyword.Handle = isDefaultKeyword;
function isExportKeyword(node) {
  return node.kind === SyntaxKind.ExportKeyword;
}
isExportKeyword.Handle = isExportKeyword;
function isInKeyword(node) {
  return node.kind === SyntaxKind.InKeyword;
}
isInKeyword.Handle = isInKeyword;
function isPrivateKeyword(node) {
  return node.kind === SyntaxKind.PrivateKeyword;
}
isPrivateKeyword.Handle = isPrivateKeyword;
function isProtectedKeyword(node) {
  return node.kind === SyntaxKind.ProtectedKeyword;
}
isProtectedKeyword.Handle = isProtectedKeyword;
function isPublicKeyword(node) {
  return node.kind === SyntaxKind.PublicKeyword;
}
isPublicKeyword.Handle = isPublicKeyword;
function isReadonlyKeyword(node) {
  return node.kind === SyntaxKind.ReadonlyKeyword;
}
isReadonlyKeyword.Handle = isReadonlyKeyword;
function isOutKeyword(node) {
  return node.kind === SyntaxKind.OutKeyword;
}
isOutKeyword.Handle = isOutKeyword;
function isOverrideKeyword(node) {
  return node.kind === SyntaxKind.OverrideKeyword;
}
isOverrideKeyword.Handle = isOverrideKeyword;
function isStaticKeyword(node) {
  return node.kind === SyntaxKind.StaticKeyword;
}
isStaticKeyword.Handle = isStaticKeyword;
function isBinaryOperatorToken(node) {
  return isBinaryOperator(node.kind);
}
isBinaryOperatorToken.Handle = isBinaryOperatorToken;
function isAssignmentOperatorToken(node) {
  return isAssignmentOperator(node.kind);
}
isAssignmentOperatorToken.Handle = isAssignmentOperatorToken;
function isNullLiteral(node) {
  return node.kind === SyntaxKind.NullKeyword;
}
isNullLiteral.Handle = isNullLiteral;
function isTrueLiteral(node) {
  return node.kind === SyntaxKind.TrueKeyword;
}
isTrueLiteral.Handle = isTrueLiteral;
function isFalseLiteral(node) {
  return node.kind === SyntaxKind.FalseKeyword;
}
isFalseLiteral.Handle = isFalseLiteral;
function isThisExpression(node) {
  return node.kind === SyntaxKind.ThisKeyword;
}
isThisExpression.Handle = isThisExpression;
function isSuperExpression(node) {
  return node.kind === SyntaxKind.SuperKeyword;
}
isSuperExpression.Handle = isSuperExpression;
function isImportExpression(node) {
  return node.kind === SyntaxKind.ImportKeyword;
}
isImportExpression.Handle = isImportExpression;

// packages/typescript-hooks/node_modules/typescript/enums/characterCodes.js
var CharacterCodes;
(function(CharacterCodes2) {
  CharacterCodes2[CharacterCodes2["EOF"] = -1] = "EOF";
  CharacterCodes2[CharacterCodes2["nullCharacter"] = 0] = "nullCharacter";
  CharacterCodes2[CharacterCodes2["maxAsciiCharacter"] = 127] = "maxAsciiCharacter";
  CharacterCodes2[CharacterCodes2["lineFeed"] = 10] = "lineFeed";
  CharacterCodes2[CharacterCodes2["carriageReturn"] = 13] = "carriageReturn";
  CharacterCodes2[CharacterCodes2["lineSeparator"] = 8232] = "lineSeparator";
  CharacterCodes2[CharacterCodes2["paragraphSeparator"] = 8233] = "paragraphSeparator";
  CharacterCodes2[CharacterCodes2["nextLine"] = 133] = "nextLine";
  CharacterCodes2[CharacterCodes2["space"] = 32] = "space";
  CharacterCodes2[CharacterCodes2["nonBreakingSpace"] = 160] = "nonBreakingSpace";
  CharacterCodes2[CharacterCodes2["enQuad"] = 8192] = "enQuad";
  CharacterCodes2[CharacterCodes2["emQuad"] = 8193] = "emQuad";
  CharacterCodes2[CharacterCodes2["enSpace"] = 8194] = "enSpace";
  CharacterCodes2[CharacterCodes2["emSpace"] = 8195] = "emSpace";
  CharacterCodes2[CharacterCodes2["threePerEmSpace"] = 8196] = "threePerEmSpace";
  CharacterCodes2[CharacterCodes2["fourPerEmSpace"] = 8197] = "fourPerEmSpace";
  CharacterCodes2[CharacterCodes2["sixPerEmSpace"] = 8198] = "sixPerEmSpace";
  CharacterCodes2[CharacterCodes2["figureSpace"] = 8199] = "figureSpace";
  CharacterCodes2[CharacterCodes2["punctuationSpace"] = 8200] = "punctuationSpace";
  CharacterCodes2[CharacterCodes2["thinSpace"] = 8201] = "thinSpace";
  CharacterCodes2[CharacterCodes2["hairSpace"] = 8202] = "hairSpace";
  CharacterCodes2[CharacterCodes2["zeroWidthSpace"] = 8203] = "zeroWidthSpace";
  CharacterCodes2[CharacterCodes2["narrowNoBreakSpace"] = 8239] = "narrowNoBreakSpace";
  CharacterCodes2[CharacterCodes2["ideographicSpace"] = 12288] = "ideographicSpace";
  CharacterCodes2[CharacterCodes2["mathematicalSpace"] = 8287] = "mathematicalSpace";
  CharacterCodes2[CharacterCodes2["ogham"] = 5765] = "ogham";
  CharacterCodes2[CharacterCodes2["replacementCharacter"] = 65533] = "replacementCharacter";
  CharacterCodes2[CharacterCodes2["_"] = 95] = "_";
  CharacterCodes2[CharacterCodes2["$"] = 36] = "$";
  CharacterCodes2[CharacterCodes2["_0"] = 48] = "_0";
  CharacterCodes2[CharacterCodes2["_1"] = 49] = "_1";
  CharacterCodes2[CharacterCodes2["_2"] = 50] = "_2";
  CharacterCodes2[CharacterCodes2["_3"] = 51] = "_3";
  CharacterCodes2[CharacterCodes2["_4"] = 52] = "_4";
  CharacterCodes2[CharacterCodes2["_5"] = 53] = "_5";
  CharacterCodes2[CharacterCodes2["_6"] = 54] = "_6";
  CharacterCodes2[CharacterCodes2["_7"] = 55] = "_7";
  CharacterCodes2[CharacterCodes2["_8"] = 56] = "_8";
  CharacterCodes2[CharacterCodes2["_9"] = 57] = "_9";
  CharacterCodes2[CharacterCodes2["a"] = 97] = "a";
  CharacterCodes2[CharacterCodes2["b"] = 98] = "b";
  CharacterCodes2[CharacterCodes2["c"] = 99] = "c";
  CharacterCodes2[CharacterCodes2["d"] = 100] = "d";
  CharacterCodes2[CharacterCodes2["e"] = 101] = "e";
  CharacterCodes2[CharacterCodes2["f"] = 102] = "f";
  CharacterCodes2[CharacterCodes2["g"] = 103] = "g";
  CharacterCodes2[CharacterCodes2["h"] = 104] = "h";
  CharacterCodes2[CharacterCodes2["i"] = 105] = "i";
  CharacterCodes2[CharacterCodes2["j"] = 106] = "j";
  CharacterCodes2[CharacterCodes2["k"] = 107] = "k";
  CharacterCodes2[CharacterCodes2["l"] = 108] = "l";
  CharacterCodes2[CharacterCodes2["m"] = 109] = "m";
  CharacterCodes2[CharacterCodes2["n"] = 110] = "n";
  CharacterCodes2[CharacterCodes2["o"] = 111] = "o";
  CharacterCodes2[CharacterCodes2["p"] = 112] = "p";
  CharacterCodes2[CharacterCodes2["q"] = 113] = "q";
  CharacterCodes2[CharacterCodes2["r"] = 114] = "r";
  CharacterCodes2[CharacterCodes2["s"] = 115] = "s";
  CharacterCodes2[CharacterCodes2["t"] = 116] = "t";
  CharacterCodes2[CharacterCodes2["u"] = 117] = "u";
  CharacterCodes2[CharacterCodes2["v"] = 118] = "v";
  CharacterCodes2[CharacterCodes2["w"] = 119] = "w";
  CharacterCodes2[CharacterCodes2["x"] = 120] = "x";
  CharacterCodes2[CharacterCodes2["y"] = 121] = "y";
  CharacterCodes2[CharacterCodes2["z"] = 122] = "z";
  CharacterCodes2[CharacterCodes2["A"] = 65] = "A";
  CharacterCodes2[CharacterCodes2["B"] = 66] = "B";
  CharacterCodes2[CharacterCodes2["C"] = 67] = "C";
  CharacterCodes2[CharacterCodes2["D"] = 68] = "D";
  CharacterCodes2[CharacterCodes2["E"] = 69] = "E";
  CharacterCodes2[CharacterCodes2["F"] = 70] = "F";
  CharacterCodes2[CharacterCodes2["G"] = 71] = "G";
  CharacterCodes2[CharacterCodes2["H"] = 72] = "H";
  CharacterCodes2[CharacterCodes2["I"] = 73] = "I";
  CharacterCodes2[CharacterCodes2["J"] = 74] = "J";
  CharacterCodes2[CharacterCodes2["K"] = 75] = "K";
  CharacterCodes2[CharacterCodes2["L"] = 76] = "L";
  CharacterCodes2[CharacterCodes2["M"] = 77] = "M";
  CharacterCodes2[CharacterCodes2["N"] = 78] = "N";
  CharacterCodes2[CharacterCodes2["O"] = 79] = "O";
  CharacterCodes2[CharacterCodes2["P"] = 80] = "P";
  CharacterCodes2[CharacterCodes2["Q"] = 81] = "Q";
  CharacterCodes2[CharacterCodes2["R"] = 82] = "R";
  CharacterCodes2[CharacterCodes2["S"] = 83] = "S";
  CharacterCodes2[CharacterCodes2["T"] = 84] = "T";
  CharacterCodes2[CharacterCodes2["U"] = 85] = "U";
  CharacterCodes2[CharacterCodes2["V"] = 86] = "V";
  CharacterCodes2[CharacterCodes2["W"] = 87] = "W";
  CharacterCodes2[CharacterCodes2["X"] = 88] = "X";
  CharacterCodes2[CharacterCodes2["Y"] = 89] = "Y";
  CharacterCodes2[CharacterCodes2["Z"] = 90] = "Z";
  CharacterCodes2[CharacterCodes2["ampersand"] = 38] = "ampersand";
  CharacterCodes2[CharacterCodes2["asterisk"] = 42] = "asterisk";
  CharacterCodes2[CharacterCodes2["at"] = 64] = "at";
  CharacterCodes2[CharacterCodes2["backslash"] = 92] = "backslash";
  CharacterCodes2[CharacterCodes2["backtick"] = 96] = "backtick";
  CharacterCodes2[CharacterCodes2["bar"] = 124] = "bar";
  CharacterCodes2[CharacterCodes2["caret"] = 94] = "caret";
  CharacterCodes2[CharacterCodes2["closeBrace"] = 125] = "closeBrace";
  CharacterCodes2[CharacterCodes2["closeBracket"] = 93] = "closeBracket";
  CharacterCodes2[CharacterCodes2["closeParen"] = 41] = "closeParen";
  CharacterCodes2[CharacterCodes2["colon"] = 58] = "colon";
  CharacterCodes2[CharacterCodes2["comma"] = 44] = "comma";
  CharacterCodes2[CharacterCodes2["dot"] = 46] = "dot";
  CharacterCodes2[CharacterCodes2["doubleQuote"] = 34] = "doubleQuote";
  CharacterCodes2[CharacterCodes2["equals"] = 61] = "equals";
  CharacterCodes2[CharacterCodes2["exclamation"] = 33] = "exclamation";
  CharacterCodes2[CharacterCodes2["greaterThan"] = 62] = "greaterThan";
  CharacterCodes2[CharacterCodes2["hash"] = 35] = "hash";
  CharacterCodes2[CharacterCodes2["lessThan"] = 60] = "lessThan";
  CharacterCodes2[CharacterCodes2["minus"] = 45] = "minus";
  CharacterCodes2[CharacterCodes2["openBrace"] = 123] = "openBrace";
  CharacterCodes2[CharacterCodes2["openBracket"] = 91] = "openBracket";
  CharacterCodes2[CharacterCodes2["openParen"] = 40] = "openParen";
  CharacterCodes2[CharacterCodes2["percent"] = 37] = "percent";
  CharacterCodes2[CharacterCodes2["plus"] = 43] = "plus";
  CharacterCodes2[CharacterCodes2["question"] = 63] = "question";
  CharacterCodes2[CharacterCodes2["semicolon"] = 59] = "semicolon";
  CharacterCodes2[CharacterCodes2["singleQuote"] = 39] = "singleQuote";
  CharacterCodes2[CharacterCodes2["slash"] = 47] = "slash";
  CharacterCodes2[CharacterCodes2["tilde"] = 126] = "tilde";
  CharacterCodes2[CharacterCodes2["backspace"] = 8] = "backspace";
  CharacterCodes2[CharacterCodes2["formFeed"] = 12] = "formFeed";
  CharacterCodes2[CharacterCodes2["byteOrderMark"] = 65279] = "byteOrderMark";
  CharacterCodes2[CharacterCodes2["tab"] = 9] = "tab";
  CharacterCodes2[CharacterCodes2["verticalTab"] = 11] = "verticalTab";
})(CharacterCodes || (CharacterCodes = {}));

// packages/typescript-hooks/node_modules/typescript/enums/jsDeclarationKind.js
var JSDeclarationKind;
(function(JSDeclarationKind2) {
  JSDeclarationKind2[JSDeclarationKind2["None"] = 0] = "None";
  JSDeclarationKind2[JSDeclarationKind2["ModuleExports"] = 1] = "ModuleExports";
  JSDeclarationKind2[JSDeclarationKind2["ExportsProperty"] = 2] = "ExportsProperty";
  JSDeclarationKind2[JSDeclarationKind2["ThisProperty"] = 3] = "ThisProperty";
  JSDeclarationKind2[JSDeclarationKind2["Property"] = 4] = "Property";
  JSDeclarationKind2[JSDeclarationKind2["ObjectDefinePropertyValue"] = 5] = "ObjectDefinePropertyValue";
  JSDeclarationKind2[JSDeclarationKind2["ObjectDefinePropertyExports"] = 6] = "ObjectDefinePropertyExports";
})(JSDeclarationKind || (JSDeclarationKind = {}));

// packages/typescript-hooks/node_modules/typescript/enums/caseSensitivity.js
var CaseSensitivity;
(function(CaseSensitivity2) {
  CaseSensitivity2[CaseSensitivity2["Insensitive"] = 0] = "Insensitive";
  CaseSensitivity2[CaseSensitivity2["Sensitive"] = 1] = "Sensitive";
})(CaseSensitivity || (CaseSensitivity = {}));

// packages/typescript-hooks/node_modules/typescript/dist/api/path.js
var CharacterCodesSlash = "/".charCodeAt(0);
var CharacterCodesBackslash = "\\".charCodeAt(0);
var CharacterCodesColon = ":".charCodeAt(0);
var CharacterCodesPercent = "%".charCodeAt(0);
var CharacterCodesCaret = "^".charCodeAt(0);
var CharacterCodes3 = "3".charCodeAt(0);
var CharacterCodesa = "a".charCodeAt(0);
var CharacterCodesz = "z".charCodeAt(0);
var CharacterCodesA = "A".charCodeAt(0);
var CharacterCodesZ = "Z".charCodeAt(0);
var CharacterCodesDot = ".".charCodeAt(0);
var directorySeparator = "/";
var altDirectorySeparator = "\\";
var urlSchemeSeparator = "://";
var backslashRegExp = /\\/g;
var fileNameLowerCaseRegExp = /[^\u0130\u0131\u00DFa-z0-9\\/:\-_. ]+/g;
var relativePathSegmentRegExp = /\/\/|(?:^|\/)\.\.?(?:$|\/)/;
function isAnyDirectorySeparator(charCode) {
  return charCode === CharacterCodesSlash || charCode === CharacterCodesBackslash;
}
function isVolumeCharacter(charCode) {
  return charCode >= CharacterCodesa && charCode <= CharacterCodesz || charCode >= CharacterCodesA && charCode <= CharacterCodesZ;
}
function getFileUrlVolumeSeparatorEnd(url, start) {
  const ch0 = url.charCodeAt(start);
  if (ch0 === CharacterCodesColon)
    return start + 1;
  if (ch0 === CharacterCodesPercent && url.charCodeAt(start + 1) === CharacterCodes3) {
    const ch2 = url.charCodeAt(start + 2);
    if (ch2 === CharacterCodesa || ch2 === CharacterCodesA)
      return start + 3;
  }
  return -1;
}
function getRootLength(path3) {
  const rootLength = getEncodedRootLength(path3);
  return rootLength < 0 ? ~rootLength : rootLength;
}
function getEncodedRootLength(path3) {
  if (!path3)
    return 0;
  const ch0 = path3.charCodeAt(0);
  if (ch0 === CharacterCodesSlash || ch0 === CharacterCodesBackslash) {
    if (path3.charCodeAt(1) !== ch0)
      return 1;
    const p1 = path3.indexOf(ch0 === CharacterCodesSlash ? directorySeparator : altDirectorySeparator, 2);
    if (p1 < 0)
      return path3.length;
    return p1 + 1;
  }
  if (ch0 === CharacterCodesCaret && path3.charCodeAt(1) === CharacterCodesSlash) {
    if (path3.startsWith(dynamicURIFileNamePrefix)) {
      const schemeEnd2 = path3.indexOf(directorySeparator, dynamicURIFileNamePrefix.length);
      if (schemeEnd2 !== -1) {
        const authorityEnd = path3.indexOf(directorySeparator, schemeEnd2 + 1);
        if (authorityEnd !== -1) {
          return authorityEnd + 1;
        }
        return ~path3.length;
      }
    }
    return 2;
  }
  if (isVolumeCharacter(ch0) && path3.charCodeAt(1) === CharacterCodesColon) {
    const ch2 = path3.charCodeAt(2);
    if (ch2 === CharacterCodesSlash || ch2 === CharacterCodesBackslash)
      return 3;
    if (path3.length === 2)
      return 2;
  }
  if (isDynamicFileName(path3))
    return 2;
  const schemeEnd = path3.indexOf(urlSchemeSeparator);
  if (schemeEnd !== -1) {
    const authorityStart = schemeEnd + urlSchemeSeparator.length;
    const authorityEnd = path3.indexOf(directorySeparator, authorityStart);
    if (authorityEnd !== -1) {
      const scheme = path3.slice(0, schemeEnd);
      const authority = path3.slice(authorityStart, authorityEnd);
      if (scheme.toLowerCase() === "file" && (authority === "" || authority.toLowerCase() === "localhost") && isVolumeCharacter(path3.charCodeAt(authorityEnd + 1))) {
        const volumeSeparatorEnd = getFileUrlVolumeSeparatorEnd(path3, authorityEnd + 2);
        if (volumeSeparatorEnd !== -1) {
          if (path3.charCodeAt(volumeSeparatorEnd) === CharacterCodesSlash) {
            return ~(volumeSeparatorEnd + 1);
          }
          if (volumeSeparatorEnd === path3.length) {
            return ~volumeSeparatorEnd;
          }
        }
      }
      return ~(authorityEnd + 1);
    }
    return ~path3.length;
  }
  return 0;
}
function hasTrailingDirectorySeparator(path3) {
  return path3.length > 0 && isAnyDirectorySeparator(path3.charCodeAt(path3.length - 1));
}
function removeTrailingDirectorySeparator(path3) {
  if (hasTrailingDirectorySeparator(path3)) {
    return path3.substr(0, path3.length - 1);
  }
  return path3;
}
function ensureTrailingDirectorySeparator(path3) {
  if (!hasTrailingDirectorySeparator(path3)) {
    return path3 + directorySeparator;
  }
  return path3;
}
function normalizeSlashes(path3) {
  return path3.includes("\\") ? path3.replace(backslashRegExp, directorySeparator) : path3;
}
function combinePaths(path3, ...paths) {
  if (path3)
    path3 = normalizeSlashes(path3);
  for (let relativePath of paths) {
    if (!relativePath)
      continue;
    relativePath = normalizeSlashes(relativePath);
    if (!path3 || getRootLength(relativePath) !== 0) {
      path3 = relativePath;
    } else {
      path3 = ensureTrailingDirectorySeparator(path3) + relativePath;
    }
  }
  return path3;
}
function simpleNormalizePath(path3) {
  if (!relativePathSegmentRegExp.test(path3)) {
    return path3;
  }
  let simplified = path3.replace(/\/\.\//g, "/");
  if (simplified.startsWith("./")) {
    simplified = simplified.slice(2);
  }
  if (simplified !== path3) {
    path3 = simplified;
    if (!relativePathSegmentRegExp.test(path3)) {
      return path3;
    }
  }
  return void 0;
}
function getNormalizedAbsolutePath(path3, currentDirectory) {
  let rootLength = getRootLength(path3);
  if (rootLength === 0 && currentDirectory) {
    path3 = combinePaths(currentDirectory, path3);
    rootLength = getRootLength(path3);
  } else {
    path3 = normalizeSlashes(path3);
  }
  const simpleNormalized = simpleNormalizePath(path3);
  if (simpleNormalized !== void 0) {
    return simpleNormalized.length > rootLength ? removeTrailingDirectorySeparator(simpleNormalized) : simpleNormalized;
  }
  const length = path3.length;
  const root = path3.substring(0, rootLength);
  let normalized;
  let index = rootLength;
  let segmentStart = index;
  let normalizedUpTo = index;
  let seenNonDotDotSegment = rootLength !== 0;
  while (index < length) {
    segmentStart = index;
    let ch = path3.charCodeAt(index);
    while (ch === CharacterCodesSlash && index + 1 < length) {
      index++;
      ch = path3.charCodeAt(index);
    }
    if (index > segmentStart) {
      normalized ??= path3.substring(0, segmentStart - 1);
      segmentStart = index;
    }
    let segmentEnd = path3.indexOf(directorySeparator, index + 1);
    if (segmentEnd === -1) {
      segmentEnd = length;
    }
    const segmentLength = segmentEnd - segmentStart;
    if (segmentLength === 1 && path3.charCodeAt(index) === CharacterCodesDot) {
      normalized ??= path3.substring(0, normalizedUpTo);
    } else if (segmentLength === 2 && path3.charCodeAt(index) === CharacterCodesDot && path3.charCodeAt(index + 1) === CharacterCodesDot) {
      if (!seenNonDotDotSegment) {
        if (normalized !== void 0) {
          normalized += normalized.length === rootLength ? ".." : "/..";
        } else {
          normalizedUpTo = index + 2;
        }
      } else if (normalized === void 0) {
        if (normalizedUpTo - 2 >= 0) {
          normalized = path3.substring(0, Math.max(rootLength, path3.lastIndexOf(directorySeparator, normalizedUpTo - 2)));
        } else {
          normalized = path3.substring(0, normalizedUpTo);
        }
      } else {
        const lastSlash = normalized.lastIndexOf(directorySeparator);
        if (lastSlash !== -1) {
          normalized = normalized.substring(0, Math.max(rootLength, lastSlash));
        } else {
          normalized = root;
        }
        if (normalized.length === rootLength) {
          seenNonDotDotSegment = rootLength !== 0;
        }
      }
    } else if (normalized !== void 0) {
      if (normalized.length !== rootLength) {
        normalized += directorySeparator;
      }
      seenNonDotDotSegment = true;
      normalized += path3.substring(segmentStart, segmentEnd);
    } else {
      seenNonDotDotSegment = true;
      normalizedUpTo = segmentEnd;
    }
    index = segmentEnd + 1;
  }
  return normalized ?? (length > rootLength ? removeTrailingDirectorySeparator(path3) : path3);
}
function isRootedDiskPath(path3) {
  return getEncodedRootLength(path3) > 0;
}
function pathKey(path3, caseSensitivity) {
  if (path3.startsWith(dynamicURIFileNamePrefix)) {
    let canonicalPath = path3;
    if (getRootLength(path3) === path3.length && !hasTrailingDirectorySeparator(path3)) {
      canonicalPath += directorySeparator;
    }
    return canonicalize(canonicalPath, CaseSensitivity.Sensitive);
  }
  return canonicalize(path3, caseSensitivity);
}
function tryPathKeyFromCanonical(path3) {
  return tryRootedPathFromNormalized(path3) === void 0 ? void 0 : path3;
}
function toRootedPath(path3, currentDirectory) {
  if (path3 === "") {
    throw new Error("Path must not be empty");
  }
  if (hasRootedURLSuffix(path3)) {
    throw new Error(`Path must not contain a URL query or fragment: ${path3}`);
  }
  if (getEncodedRootLength(path3) === 0 && currentDirectory !== void 0 && hasURLRoot(currentDirectory) && /[?#]/.test(path3)) {
    throw new Error(`Relative URL path must not contain a query or fragment: ${path3}`);
  }
  let normalized = getNormalizedAbsolutePath(path3, currentDirectory);
  if (normalized === "" || getRootLength(normalized) === 0 || hasRootedURLSuffix(normalized)) {
    throw new Error(`Path is not rooted: ${normalized}`);
  }
  if (getRootLength(normalized) === normalized.length && !hasTrailingDirectorySeparator(normalized)) {
    normalized += directorySeparator;
  }
  return normalized;
}
function tryRootedPathFromNormalized(path3) {
  if (hasRootedURLSuffix(path3)) {
    return void 0;
  }
  const rootLength = getRootLength(path3);
  if (path3 === "" || rootLength === 0 || path3.includes("\\") || hasRelativePathSegment(path3, rootLength) || path3.length === rootLength && !hasTrailingDirectorySeparator(path3) || path3.length > rootLength && hasTrailingDirectorySeparator(path3)) {
    return void 0;
  }
  return path3;
}
function hasRootedURLSuffix(path3) {
  if (!hasURLRoot(path3)) {
    return false;
  }
  const schemeEnd = path3.indexOf(urlSchemeSeparator);
  const suffixStart = path3.search(/[?#]/);
  return suffixStart >= schemeEnd + urlSchemeSeparator.length;
}
function hasURLRoot(path3) {
  return getEncodedRootLength(path3) < 0 && path3.includes(urlSchemeSeparator);
}
function hasRelativePathSegment(path3, start) {
  if (start === path3.length) {
    return false;
  }
  let segmentStart = start;
  for (let index = start; index <= path3.length; index++) {
    if (index !== path3.length && path3.charCodeAt(index) !== CharacterCodesSlash) {
      continue;
    }
    const segmentLength = index - segmentStart;
    if (segmentLength === 0 || segmentLength === 1 && path3.charCodeAt(segmentStart) === CharacterCodesDot || segmentLength === 2 && path3.charCodeAt(segmentStart) === CharacterCodesDot && path3.charCodeAt(segmentStart + 1) === CharacterCodesDot) {
      return true;
    }
    segmentStart = index + 1;
  }
  return false;
}
function toRootedFilePath(fileName, currentDirectory) {
  return toRootedPath(fileName, currentDirectory);
}
function toRootedDirectoryPath(directory, currentDirectory) {
  return toRootedPath(directory, currentDirectory);
}
function canonicalize(text, caseSensitivity) {
  return isCaseSensitive(caseSensitivity) ? text : toFileNameLowerCase(text);
}
function isCaseSensitive(caseSensitivity) {
  return caseSensitivity === CaseSensitivity.Sensitive;
}
function toLowerCasePerCodePoint(text) {
  let result = "";
  for (const char of text) {
    result += char.toLowerCase();
  }
  return result;
}
function toFileNameLowerCase(fileName) {
  return fileNameLowerCaseRegExp.test(fileName) ? fileName.replace(fileNameLowerCaseRegExp, toLowerCasePerCodePoint) : fileName;
}
var bundledScheme = "bundled:///";
var dynamicURIFileNamePrefix = "^/~ts-uri~/";
var dynamicURIPathSegmentEscapePrefix = "~ts-uri-escape~";
var dynamicURIModuleSpecifierEscapePrefix = "~ts-uri-spec~";
var dynamicURINoPathEscapePrefix = "~ts-uri-no-path~";
var dynamicURIPathSegmentEscapeRegExp = /(?:^|\/)(?:\.{1,2}(?:\/|$)|~ts-uri-escape~|~ts-uri-spec~|~ts-uri-no-path~)/;
function isBundled(path3) {
  return path3.startsWith(bundledScheme);
}
function isDynamicFileName(fileName) {
  return fileName.startsWith("^/");
}
function splitVolumePathPreservingCase(path3) {
  if (path3.length >= 2 && isVolumeCharacter(path3.charCodeAt(0)) && path3.charCodeAt(1) === CharacterCodesColon) {
    return [path3.substring(0, 2), path3.substring(2), true];
  }
  return ["", path3, false];
}
function documentURIToFileName(uri) {
  if (isBundled(uri)) {
    return uri;
  }
  if (uri.startsWith("file://")) {
    let parsed;
    try {
      parsed = new URL(uri);
    } catch {
      throw new Error("invalid file URI: " + uri);
    }
    const path4 = decodeURIComponent(parsed.pathname);
    if (parsed.host !== "") {
      return "//" + parsed.host + path4;
    }
    if (path4.length >= 3 && path4.charCodeAt(0) === CharacterCodesSlash) {
      const [volume, rest, ok] = splitVolumePathPreservingCase(path4.substring(1));
      if (ok) {
        return volume + rest;
      }
    }
    return path4;
  }
  const colonIndex = uri.indexOf(":");
  if (colonIndex === -1) {
    throw new Error("invalid URI: " + uri);
  }
  const scheme = uri.substring(0, colonIndex);
  let path3 = uri.substring(colonIndex + 1);
  let suffix = "";
  const suffixStart = path3.search(/[?#]/);
  if (suffixStart !== -1) {
    suffix = path3.substring(suffixStart);
    path3 = path3.substring(0, suffixStart);
  }
  let authority = "ts-nul-authority";
  let hasAuthority = false;
  let hasPath = true;
  if (path3.startsWith("//")) {
    hasAuthority = true;
    const rest = path3.substring(2);
    const slashIndex = rest.indexOf("/");
    if (slashIndex === -1) {
      authority = rest;
      path3 = "";
      hasPath = false;
    } else {
      authority = rest.substring(0, slashIndex);
      path3 = rest.substring(slashIndex + 1);
    }
  }
  let encodedAuthority = authority;
  if (hasAuthority) {
    encodedAuthority = authority === "ts-nul-authority" ? forceEncodeDynamicURIPathSegment(
      authority,
      /*preserveExtension*/
      false
    ) : encodeDynamicURIPath(authority);
  }
  const encodedPath = hasPath ? encodeDynamicURIPathWithSuffix(path3, suffix) : encodeDynamicURINoPath(suffix);
  return dynamicURIFileNamePrefix + scheme + "/" + encodedAuthority + "/" + encodedPath;
}
function encodeDynamicURIPath(path3, preserveFinalExtension = true) {
  if (!dynamicURIPathNeedsEncoding(path3)) {
    if (!isRootedDiskPath(path3)) {
      return path3;
    }
  }
  const segments = path3.split("/");
  for (let i = 0; i < segments.length; i++) {
    segments[i] = encodeDynamicURIPathSegment(segments[i], preserveFinalExtension && i === segments.length - 1);
  }
  if (isRootedDiskPath(segments.join("/"))) {
    segments[0] = forceEncodeDynamicURIPathSegment(segments[0], segments.length === 1 && preserveFinalExtension);
  }
  return segments.join("/");
}
function encodeDynamicURIPathWithSuffix(path3, suffix) {
  if (suffix === "") {
    return encodeDynamicURIPath(path3);
  }
  const slash = path3.lastIndexOf("/");
  const before = slash === -1 ? "" : encodeDynamicURIPath(
    path3.substring(0, slash),
    /*preserveFinalExtension*/
    false
  ) + "/";
  return before + forceEncodeDynamicURIPathSegmentWithSuffix(path3.substring(slash + 1), suffix);
}
function dynamicURIPathNeedsEncoding(path3) {
  return path3 === "" || path3.startsWith("/") || path3.endsWith("/") || path3.includes("//") || path3.includes("\\") || dynamicURIPathSegmentEscapeRegExp.test(path3);
}
function dynamicURIPathSegmentNeedsEncoding(segment) {
  return segment === "" || segment === "." || segment === ".." || segment.startsWith(dynamicURIPathSegmentEscapePrefix) || segment.startsWith(dynamicURIModuleSpecifierEscapePrefix) || segment.startsWith(dynamicURINoPathEscapePrefix) || segment.includes("\\");
}
function encodeDynamicURIPathSegment(segment, preserveExtension) {
  if (dynamicURIPathSegmentNeedsEncoding(segment)) {
    return forceEncodeDynamicURIPathSegment(segment, preserveExtension);
  }
  return segment;
}
function forceEncodeDynamicURIPathSegment(segment, preserveExtension) {
  let extension = "";
  if (preserveExtension && segment !== "." && segment !== "..") {
    [segment, extension] = splitDynamicURIFileExtension(segment);
  }
  let hex = "";
  const encoded = encodeURIComponent(segment);
  for (let i = 0; i < encoded.length; i++) {
    if (encoded.charCodeAt(i) === CharacterCodesPercent) {
      hex += encoded.slice(i + 1, i + 3).toLowerCase();
      i += 2;
    } else {
      hex += encoded.charCodeAt(i).toString(16).padStart(2, "0");
    }
  }
  return dynamicURIPathSegmentEscapePrefix + hex + "~" + extension;
}
function forceEncodeDynamicURIPathSegmentWithSuffix(segment, suffix) {
  const [base, extension] = splitDynamicURIFileExtension(segment);
  return forceEncodeDynamicURIPathSegment(
    base + "\0" + suffix,
    /*preserveExtension*/
    false
  ) + extension;
}
function splitDynamicURIFileExtension(segment) {
  const extension = getDynamicURIFileExtension(segment);
  return extension === "" ? [segment, extension] : [segment.substring(0, segment.length - extension.length), extension];
}
function getDynamicURIFileExtension(segment) {
  const baseStart = segment.lastIndexOf("\\") + 1;
  for (const extension of [".d.ts", ".d.mts", ".d.cts"]) {
    if (segment.endsWith(extension) && segment.length - extension.length >= baseStart) {
      return extension;
    }
  }
  if (segment.endsWith(".ts")) {
    const declaration = segment.indexOf(".d.", baseStart);
    if (declaration !== -1) {
      return segment.substring(declaration);
    }
  }
  const dot = segment.lastIndexOf(".");
  return dot > segment.lastIndexOf("\\") ? segment.substring(dot) : "";
}
function encodeDynamicURINoPath(suffix) {
  let hex = "";
  const encoded = encodeURIComponent(suffix);
  for (let i = 0; i < encoded.length; i++) {
    if (encoded.charCodeAt(i) === CharacterCodesPercent) {
      hex += encoded.substring(i + 1, i + 3).toLowerCase();
      i += 2;
    } else {
      hex += encoded.charCodeAt(i).toString(16).padStart(2, "0");
    }
  }
  return dynamicURINoPathEscapePrefix + hex + "~";
}

// packages/typescript-hooks/node_modules/typescript/dist/ast/modifiers.js
function getModifiers(node) {
  const modifiers = node.modifiers?.filter(isModifier);
  return modifiers?.length ? modifiers : void 0;
}
function modifierToFlag(kind) {
  switch (kind) {
    case SyntaxKind.StaticKeyword:
      return ModifierFlags.Static;
    case SyntaxKind.PublicKeyword:
      return ModifierFlags.Public;
    case SyntaxKind.ProtectedKeyword:
      return ModifierFlags.Protected;
    case SyntaxKind.PrivateKeyword:
      return ModifierFlags.Private;
    case SyntaxKind.AbstractKeyword:
      return ModifierFlags.Abstract;
    case SyntaxKind.AccessorKeyword:
      return ModifierFlags.Accessor;
    case SyntaxKind.ExportKeyword:
      return ModifierFlags.Export;
    case SyntaxKind.DeclareKeyword:
      return ModifierFlags.Ambient;
    case SyntaxKind.ConstKeyword:
      return ModifierFlags.Const;
    case SyntaxKind.DefaultKeyword:
      return ModifierFlags.Default;
    case SyntaxKind.AsyncKeyword:
      return ModifierFlags.Async;
    case SyntaxKind.ReadonlyKeyword:
      return ModifierFlags.Readonly;
    case SyntaxKind.OverrideKeyword:
      return ModifierFlags.Override;
    case SyntaxKind.InKeyword:
      return ModifierFlags.In;
    case SyntaxKind.OutKeyword:
      return ModifierFlags.Out;
    case SyntaxKind.Decorator:
      return ModifierFlags.Decorator;
    default:
      return ModifierFlags.None;
  }
}

// packages/typescript-hooks/node_modules/typescript/dist/ast/utils.js
var syntaxKindNames;
function getSyntaxKindNames() {
  if (!syntaxKindNames) {
    syntaxKindNames = /* @__PURE__ */ new Map();
    for (const name of Object.keys(SyntaxKind)) {
      const val = SyntaxKind[name];
      if (typeof val === "number" && !syntaxKindNames.has(val)) {
        syntaxKindNames.set(val, name);
      }
    }
    syntaxKindNames.set(SyntaxKind.EndOfFile, "EndOfFileToken");
  }
  return syntaxKindNames;
}
function formatSyntaxKind(kind) {
  return getSyntaxKindNames().get(kind) ?? `Unknown(${kind})`;
}
var originalNodes = /* @__PURE__ */ new WeakMap();
function setOriginalNode(node, original) {
  if (original && original !== node) {
    originalNodes.set(node, original);
  }
  return node;
}
function getOriginalNode(node) {
  let original = originalNodes.get(node);
  while (original) {
    node = original;
    original = originalNodes.get(node);
  }
  return node;
}
function unescapeLeadingUnderscores(identifier) {
  const id = identifier;
  return id.length >= 3 && id.charCodeAt(0) === CharacterCodes._ && id.charCodeAt(1) === CharacterCodes._ && id.charCodeAt(2) === CharacterCodes._ ? id.slice(1) : id;
}
function symbolName(symbol) {
  const privateName = /^__#\d+@(#.*)$/.exec(symbol.escapedName);
  return privateName ? privateName[1] : unescapeLeadingUnderscores(symbol.escapedName);
}
function cloneSourceFileData(sourceFile) {
  return {
    statements: sourceFile.statements,
    endOfFileToken: sourceFile.endOfFileToken,
    text: sourceFile.text,
    originalText: sourceFile.originalText,
    spanMap: sourceFile.spanMap,
    contentMapper: sourceFile.contentMapper,
    virtualFileName: sourceFile.virtualFileName,
    diagnosticDirectives: sourceFile.diagnosticDirectives,
    supplementalSourceFileNames: sourceFile.supplementalSourceFileNames,
    canonicalSourceFileName: sourceFile.canonicalSourceFileName,
    fileName: sourceFile.fileName,
    path: sourceFile.path,
    languageVariant: sourceFile.languageVariant,
    scriptKind: sourceFile.scriptKind,
    isDeclarationFile: sourceFile.isDeclarationFile,
    referencedFiles: sourceFile.referencedFiles,
    typeReferenceDirectives: sourceFile.typeReferenceDirectives,
    libReferenceDirectives: sourceFile.libReferenceDirectives,
    imports: sourceFile.imports,
    moduleAugmentations: sourceFile.moduleAugmentations,
    ambientModuleNames: sourceFile.ambientModuleNames,
    externalModuleIndicator: sourceFile.externalModuleIndicator,
    tokenCache: void 0
  };
}

// packages/typescript-hooks/node_modules/typescript/dist/ast/is.js
function isTypeNode(node) {
  return isTypeNodeKind(node.kind);
}
function isTypeNodeKind(kind) {
  return kind >= SyntaxKind.FirstTypeNode && kind <= SyntaxKind.LastTypeNode || kind === SyntaxKind.AnyKeyword || kind === SyntaxKind.UnknownKeyword || kind === SyntaxKind.NumberKeyword || kind === SyntaxKind.BigIntKeyword || kind === SyntaxKind.ObjectKeyword || kind === SyntaxKind.BooleanKeyword || kind === SyntaxKind.StringKeyword || kind === SyntaxKind.SymbolKeyword || kind === SyntaxKind.VoidKeyword || kind === SyntaxKind.UndefinedKeyword || kind === SyntaxKind.NeverKeyword || kind === SyntaxKind.IntrinsicKeyword || kind === SyntaxKind.JSDocAllType || kind === SyntaxKind.JSDocNullableType || kind === SyntaxKind.JSDocNonNullableType || kind === SyntaxKind.JSDocOptionalType || kind === SyntaxKind.JSDocVariadicType || kind === SyntaxKind.JSDocTypeExpression || kind === SyntaxKind.JSDocTypeLiteral || kind === SyntaxKind.JSDocSignature;
}
function isStatement(node) {
  const kind = node.kind;
  return kind === SyntaxKind.VariableStatement || kind === SyntaxKind.EmptyStatement || kind === SyntaxKind.ExpressionStatement || kind === SyntaxKind.IfStatement || kind === SyntaxKind.DoStatement || kind === SyntaxKind.WhileStatement || kind === SyntaxKind.ForStatement || kind === SyntaxKind.ForInStatement || kind === SyntaxKind.ForOfStatement || kind === SyntaxKind.ContinueStatement || kind === SyntaxKind.BreakStatement || kind === SyntaxKind.ReturnStatement || kind === SyntaxKind.WithStatement || kind === SyntaxKind.SwitchStatement || kind === SyntaxKind.LabeledStatement || kind === SyntaxKind.ThrowStatement || kind === SyntaxKind.TryStatement || kind === SyntaxKind.DebuggerStatement || kind === SyntaxKind.InterfaceDeclaration || kind === SyntaxKind.TypeAliasDeclaration || kind === SyntaxKind.EnumDeclaration || kind === SyntaxKind.ModuleDeclaration || kind === SyntaxKind.ImportDeclaration || kind === SyntaxKind.ImportEqualsDeclaration || kind === SyntaxKind.ExportDeclaration || kind === SyntaxKind.ExportAssignment || kind === SyntaxKind.NamespaceExportDeclaration || kind === SyntaxKind.FunctionDeclaration || kind === SyntaxKind.ClassDeclaration || kind === SyntaxKind.MissingDeclaration || kind === SyntaxKind.NotEmittedStatement || kind === SyntaxKind.Block;
}
function isExpression(node) {
  const kind = node.kind;
  return kind === SyntaxKind.ConditionalExpression || kind === SyntaxKind.YieldExpression || kind === SyntaxKind.ArrowFunction || kind === SyntaxKind.BinaryExpression || kind === SyntaxKind.SpreadElement || kind === SyntaxKind.AsExpression || kind === SyntaxKind.OmittedExpression || kind === SyntaxKind.SatisfiesExpression || kind === SyntaxKind.PrefixUnaryExpression || kind === SyntaxKind.PostfixUnaryExpression || kind === SyntaxKind.DeleteExpression || kind === SyntaxKind.TypeOfExpression || kind === SyntaxKind.VoidExpression || kind === SyntaxKind.AwaitExpression || kind === SyntaxKind.TypeAssertionExpression || kind === SyntaxKind.CallExpression || kind === SyntaxKind.NewExpression || kind === SyntaxKind.TaggedTemplateExpression || kind === SyntaxKind.NonNullExpression || kind === SyntaxKind.MetaProperty || kind === SyntaxKind.JsxExpression || kind === SyntaxKind.PropertyAccessExpression || kind === SyntaxKind.ElementAccessExpression || kind === SyntaxKind.FunctionExpression || kind === SyntaxKind.ClassExpression || kind === SyntaxKind.ParenthesizedExpression || kind === SyntaxKind.ArrayLiteralExpression || kind === SyntaxKind.ObjectLiteralExpression || kind === SyntaxKind.TemplateExpression || kind === SyntaxKind.Identifier || kind === SyntaxKind.PrivateIdentifier || kind === SyntaxKind.NumericLiteral || kind === SyntaxKind.BigIntLiteral || kind === SyntaxKind.StringLiteral || kind === SyntaxKind.RegularExpressionLiteral || kind === SyntaxKind.NoSubstitutionTemplateLiteral || kind === SyntaxKind.JsxElement || kind === SyntaxKind.JsxSelfClosingElement || kind === SyntaxKind.JsxFragment || kind === SyntaxKind.NullKeyword || kind === SyntaxKind.TrueKeyword || kind === SyntaxKind.FalseKeyword || kind === SyntaxKind.ThisKeyword || kind === SyntaxKind.SuperKeyword || kind === SyntaxKind.ImportKeyword || kind === SyntaxKind.ExpressionWithTypeArguments;
}
function isLeftHandSideExpression(node) {
  return isLeftHandSideExpressionKind(skipPartiallyEmittedExpressions(node).kind);
}
function skipPartiallyEmittedExpressions(node) {
  return skipOuterExpressions(node, OuterExpressionKinds.PartiallyEmittedExpressions);
}
function isLeftHandSideExpressionKind(kind) {
  switch (kind) {
    case SyntaxKind.PropertyAccessExpression:
    case SyntaxKind.ElementAccessExpression:
    case SyntaxKind.NewExpression:
    case SyntaxKind.CallExpression:
    case SyntaxKind.JsxElement:
    case SyntaxKind.JsxSelfClosingElement:
    case SyntaxKind.JsxFragment:
    case SyntaxKind.TaggedTemplateExpression:
    case SyntaxKind.ArrayLiteralExpression:
    case SyntaxKind.ParenthesizedExpression:
    case SyntaxKind.ObjectLiteralExpression:
    case SyntaxKind.ClassExpression:
    case SyntaxKind.FunctionExpression:
    case SyntaxKind.Identifier:
    case SyntaxKind.PrivateIdentifier:
    // technically this is only an Expression if it's in a `#field in expr` BinaryExpression
    case SyntaxKind.RegularExpressionLiteral:
    case SyntaxKind.NumericLiteral:
    case SyntaxKind.BigIntLiteral:
    case SyntaxKind.StringLiteral:
    case SyntaxKind.NoSubstitutionTemplateLiteral:
    case SyntaxKind.TemplateExpression:
    case SyntaxKind.FalseKeyword:
    case SyntaxKind.NullKeyword:
    case SyntaxKind.ThisKeyword:
    case SyntaxKind.TrueKeyword:
    case SyntaxKind.SuperKeyword:
    case SyntaxKind.NonNullExpression:
    case SyntaxKind.ExpressionWithTypeArguments:
    case SyntaxKind.MetaProperty:
    case SyntaxKind.ImportKeyword:
      return true;
    default:
      return false;
  }
}
function isOuterExpression(node, kinds = OuterExpressionKinds.All) {
  switch (node.kind) {
    case SyntaxKind.ParenthesizedExpression:
      if (kinds & OuterExpressionKinds.ExcludeJSDocTypeAssertion && isJSDocTypeAssertion(node)) {
        return false;
      }
      return (kinds & OuterExpressionKinds.Parentheses) !== 0;
    case SyntaxKind.TypeAssertionExpression:
    case SyntaxKind.AsExpression:
      return (kinds & OuterExpressionKinds.TypeAssertions) !== 0;
    case SyntaxKind.SatisfiesExpression:
      return (kinds & (OuterExpressionKinds.ExpressionsWithTypeArguments | OuterExpressionKinds.Satisfies)) !== 0;
    case SyntaxKind.ExpressionWithTypeArguments:
      return (kinds & OuterExpressionKinds.ExpressionsWithTypeArguments) !== 0;
    case SyntaxKind.NonNullExpression:
      return (kinds & OuterExpressionKinds.NonNullAssertions) !== 0;
    case SyntaxKind.PartiallyEmittedExpression:
      return (kinds & OuterExpressionKinds.PartiallyEmittedExpressions) !== 0;
  }
  return false;
}
function skipOuterExpressions(node, kinds = OuterExpressionKinds.All) {
  while (isOuterExpression(node, kinds)) {
    node = node.expression;
  }
  return node;
}
function isJSDocTypeAssertion(node) {
  const sourceFile = node.getSourceFile();
  if (sourceFile.scriptKind !== ScriptKind.JS && sourceFile.scriptKind !== ScriptKind.JSX) {
    return false;
  }
  const expression = node.expression;
  if (expression.kind !== SyntaxKind.AsExpression) {
    return false;
  }
  const asExpression = expression;
  return !!asExpression.type && (asExpression.type.flags & NodeFlags.Reparsed) !== 0;
}
function isConciseBody(node) {
  return node.kind === SyntaxKind.Block || isExpression(node);
}
function isForInitializer(node) {
  return node.kind === SyntaxKind.VariableDeclarationList || isExpression(node);
}
function isQuestionOrExclamationToken(node) {
  return node.kind === SyntaxKind.QuestionToken || node.kind === SyntaxKind.ExclamationToken;
}
function isReadonlyKeywordOrPlusOrMinusToken(node) {
  return node.kind === SyntaxKind.ReadonlyKeyword || node.kind === SyntaxKind.PlusToken || node.kind === SyntaxKind.MinusToken;
}
function isQuestionOrPlusOrMinusToken(node) {
  return node.kind === SyntaxKind.QuestionToken || node.kind === SyntaxKind.PlusToken || node.kind === SyntaxKind.MinusToken;
}
function isJSDocTypeExpressionOrJSDocTypeLiteral(node) {
  return node.kind === SyntaxKind.JSDocTypeExpression || node.kind === SyntaxKind.JSDocTypeLiteral;
}
function isJsxTagNameExpression(node) {
  const kind = node.kind;
  return kind === SyntaxKind.ThisKeyword || kind === SyntaxKind.Identifier || kind === SyntaxKind.PropertyAccessExpression || kind === SyntaxKind.JsxNamespacedName;
}

// packages/typescript-hooks/node_modules/typescript/enums/commentDirectiveType.js
var CommentDirectiveType;
(function(CommentDirectiveType2) {
  CommentDirectiveType2[CommentDirectiveType2["ExpectError"] = 0] = "ExpectError";
  CommentDirectiveType2[CommentDirectiveType2["Ignore"] = 1] = "Ignore";
})(CommentDirectiveType || (CommentDirectiveType = {}));

// packages/typescript-hooks/node_modules/typescript/enums/languageVariant.js
var LanguageVariant;
(function(LanguageVariant2) {
  LanguageVariant2[LanguageVariant2["Standard"] = 0] = "Standard";
  LanguageVariant2[LanguageVariant2["JSX"] = 1] = "JSX";
})(LanguageVariant || (LanguageVariant = {}));

// packages/typescript-hooks/node_modules/typescript/enums/regularExpressionFlags.js
var RegularExpressionFlags;
(function(RegularExpressionFlags2) {
  RegularExpressionFlags2[RegularExpressionFlags2["None"] = 0] = "None";
  RegularExpressionFlags2[RegularExpressionFlags2["HasIndices"] = 1] = "HasIndices";
  RegularExpressionFlags2[RegularExpressionFlags2["Global"] = 2] = "Global";
  RegularExpressionFlags2[RegularExpressionFlags2["IgnoreCase"] = 4] = "IgnoreCase";
  RegularExpressionFlags2[RegularExpressionFlags2["Multiline"] = 8] = "Multiline";
  RegularExpressionFlags2[RegularExpressionFlags2["DotAll"] = 16] = "DotAll";
  RegularExpressionFlags2[RegularExpressionFlags2["Unicode"] = 32] = "Unicode";
  RegularExpressionFlags2[RegularExpressionFlags2["UnicodeSets"] = 64] = "UnicodeSets";
  RegularExpressionFlags2[RegularExpressionFlags2["Sticky"] = 128] = "Sticky";
  RegularExpressionFlags2[RegularExpressionFlags2["AnyUnicodeMode"] = 96] = "AnyUnicodeMode";
})(RegularExpressionFlags || (RegularExpressionFlags = {}));

// packages/typescript-hooks/node_modules/typescript/enums/scriptTarget.js
var ScriptTarget;
(function(ScriptTarget2) {
  ScriptTarget2[ScriptTarget2["ES2015"] = 2] = "ES2015";
  ScriptTarget2[ScriptTarget2["ES2016"] = 3] = "ES2016";
  ScriptTarget2[ScriptTarget2["ES2017"] = 4] = "ES2017";
  ScriptTarget2[ScriptTarget2["ES2018"] = 5] = "ES2018";
  ScriptTarget2[ScriptTarget2["ES2019"] = 6] = "ES2019";
  ScriptTarget2[ScriptTarget2["ES2020"] = 7] = "ES2020";
  ScriptTarget2[ScriptTarget2["ES2021"] = 8] = "ES2021";
  ScriptTarget2[ScriptTarget2["ES2022"] = 9] = "ES2022";
  ScriptTarget2[ScriptTarget2["ES2023"] = 10] = "ES2023";
  ScriptTarget2[ScriptTarget2["ES2024"] = 11] = "ES2024";
  ScriptTarget2[ScriptTarget2["ES2025"] = 12] = "ES2025";
  ScriptTarget2[ScriptTarget2["ES2026"] = 13] = "ES2026";
  ScriptTarget2[ScriptTarget2["ESNext"] = 99] = "ESNext";
  ScriptTarget2[ScriptTarget2["JSON"] = 100] = "JSON";
  ScriptTarget2[ScriptTarget2["Latest"] = 99] = "Latest";
})(ScriptTarget || (ScriptTarget = {}));

// packages/typescript-hooks/node_modules/typescript/enums/tokenFlags.js
var TokenFlags;
(function(TokenFlags2) {
  TokenFlags2[TokenFlags2["None"] = 0] = "None";
  TokenFlags2[TokenFlags2["PrecedingLineBreak"] = 1] = "PrecedingLineBreak";
  TokenFlags2[TokenFlags2["PrecedingJSDocComment"] = 2] = "PrecedingJSDocComment";
  TokenFlags2[TokenFlags2["Unterminated"] = 4] = "Unterminated";
  TokenFlags2[TokenFlags2["ExtendedUnicodeEscape"] = 8] = "ExtendedUnicodeEscape";
  TokenFlags2[TokenFlags2["Scientific"] = 16] = "Scientific";
  TokenFlags2[TokenFlags2["Octal"] = 32] = "Octal";
  TokenFlags2[TokenFlags2["HexSpecifier"] = 64] = "HexSpecifier";
  TokenFlags2[TokenFlags2["BinarySpecifier"] = 128] = "BinarySpecifier";
  TokenFlags2[TokenFlags2["OctalSpecifier"] = 256] = "OctalSpecifier";
  TokenFlags2[TokenFlags2["ContainsSeparator"] = 512] = "ContainsSeparator";
  TokenFlags2[TokenFlags2["UnicodeEscape"] = 1024] = "UnicodeEscape";
  TokenFlags2[TokenFlags2["ContainsInvalidEscape"] = 2048] = "ContainsInvalidEscape";
  TokenFlags2[TokenFlags2["HexEscape"] = 4096] = "HexEscape";
  TokenFlags2[TokenFlags2["ContainsLeadingZero"] = 8192] = "ContainsLeadingZero";
  TokenFlags2[TokenFlags2["ContainsInvalidSeparator"] = 16384] = "ContainsInvalidSeparator";
  TokenFlags2[TokenFlags2["PrecedingJSDocLeadingAsterisks"] = 32768] = "PrecedingJSDocLeadingAsterisks";
  TokenFlags2[TokenFlags2["SingleQuote"] = 65536] = "SingleQuote";
  TokenFlags2[TokenFlags2["PrecedingJSDocWithDeprecated"] = 131072] = "PrecedingJSDocWithDeprecated";
  TokenFlags2[TokenFlags2["PrecedingJSDocWithSeeOrLink"] = 262144] = "PrecedingJSDocWithSeeOrLink";
  TokenFlags2[TokenFlags2["BinaryOrOctalSpecifier"] = 384] = "BinaryOrOctalSpecifier";
  TokenFlags2[TokenFlags2["WithSpecifier"] = 448] = "WithSpecifier";
  TokenFlags2[TokenFlags2["StringLiteralFlags"] = 72716] = "StringLiteralFlags";
  TokenFlags2[TokenFlags2["NumericLiteralFlags"] = 25584] = "NumericLiteralFlags";
  TokenFlags2[TokenFlags2["TemplateLiteralLikeFlags"] = 7180] = "TemplateLiteralLikeFlags";
  TokenFlags2[TokenFlags2["RegularExpressionLiteralFlags"] = 4] = "RegularExpressionLiteralFlags";
  TokenFlags2[TokenFlags2["IsInvalid"] = 26656] = "IsInvalid";
})(TokenFlags || (TokenFlags = {}));

// packages/typescript-hooks/node_modules/typescript/dist/ast/scanner.js
var EscapeSequenceScanningFlags = {
  String: 1 << 0,
  ReportErrors: 1 << 1,
  RegularExpression: 1 << 2,
  AnnexB: 1 << 3,
  AnyUnicodeMode: 1 << 4,
  AtomEscape: 1 << 5,
  ReportInvalidEscapeErrors: 1 << 2 | 1 << 1,
  AllowExtendedUnicodeEscape: 1 << 0 | 1 << 4
};
function tokenIsIdentifierOrKeyword(token) {
  return token >= SyntaxKind.Identifier;
}
var textToKeywordObj = {
  abstract: SyntaxKind.AbstractKeyword,
  accessor: SyntaxKind.AccessorKeyword,
  any: SyntaxKind.AnyKeyword,
  as: SyntaxKind.AsKeyword,
  asserts: SyntaxKind.AssertsKeyword,
  assert: SyntaxKind.AssertKeyword,
  bigint: SyntaxKind.BigIntKeyword,
  boolean: SyntaxKind.BooleanKeyword,
  break: SyntaxKind.BreakKeyword,
  case: SyntaxKind.CaseKeyword,
  catch: SyntaxKind.CatchKeyword,
  class: SyntaxKind.ClassKeyword,
  continue: SyntaxKind.ContinueKeyword,
  const: SyntaxKind.ConstKeyword,
  ["constructor"]: SyntaxKind.ConstructorKeyword,
  debugger: SyntaxKind.DebuggerKeyword,
  declare: SyntaxKind.DeclareKeyword,
  default: SyntaxKind.DefaultKeyword,
  defer: SyntaxKind.DeferKeyword,
  delete: SyntaxKind.DeleteKeyword,
  do: SyntaxKind.DoKeyword,
  else: SyntaxKind.ElseKeyword,
  enum: SyntaxKind.EnumKeyword,
  export: SyntaxKind.ExportKeyword,
  extends: SyntaxKind.ExtendsKeyword,
  false: SyntaxKind.FalseKeyword,
  finally: SyntaxKind.FinallyKeyword,
  for: SyntaxKind.ForKeyword,
  from: SyntaxKind.FromKeyword,
  function: SyntaxKind.FunctionKeyword,
  get: SyntaxKind.GetKeyword,
  if: SyntaxKind.IfKeyword,
  implements: SyntaxKind.ImplementsKeyword,
  import: SyntaxKind.ImportKeyword,
  in: SyntaxKind.InKeyword,
  infer: SyntaxKind.InferKeyword,
  instanceof: SyntaxKind.InstanceOfKeyword,
  interface: SyntaxKind.InterfaceKeyword,
  intrinsic: SyntaxKind.IntrinsicKeyword,
  is: SyntaxKind.IsKeyword,
  keyof: SyntaxKind.KeyOfKeyword,
  let: SyntaxKind.LetKeyword,
  module: SyntaxKind.ModuleKeyword,
  namespace: SyntaxKind.NamespaceKeyword,
  never: SyntaxKind.NeverKeyword,
  new: SyntaxKind.NewKeyword,
  null: SyntaxKind.NullKeyword,
  number: SyntaxKind.NumberKeyword,
  object: SyntaxKind.ObjectKeyword,
  package: SyntaxKind.PackageKeyword,
  private: SyntaxKind.PrivateKeyword,
  protected: SyntaxKind.ProtectedKeyword,
  public: SyntaxKind.PublicKeyword,
  override: SyntaxKind.OverrideKeyword,
  out: SyntaxKind.OutKeyword,
  readonly: SyntaxKind.ReadonlyKeyword,
  require: SyntaxKind.RequireKeyword,
  global: SyntaxKind.GlobalKeyword,
  return: SyntaxKind.ReturnKeyword,
  satisfies: SyntaxKind.SatisfiesKeyword,
  set: SyntaxKind.SetKeyword,
  source: SyntaxKind.SourceKeyword,
  static: SyntaxKind.StaticKeyword,
  string: SyntaxKind.StringKeyword,
  super: SyntaxKind.SuperKeyword,
  switch: SyntaxKind.SwitchKeyword,
  symbol: SyntaxKind.SymbolKeyword,
  this: SyntaxKind.ThisKeyword,
  throw: SyntaxKind.ThrowKeyword,
  true: SyntaxKind.TrueKeyword,
  try: SyntaxKind.TryKeyword,
  type: SyntaxKind.TypeKeyword,
  typeof: SyntaxKind.TypeOfKeyword,
  undefined: SyntaxKind.UndefinedKeyword,
  unique: SyntaxKind.UniqueKeyword,
  unknown: SyntaxKind.UnknownKeyword,
  using: SyntaxKind.UsingKeyword,
  var: SyntaxKind.VarKeyword,
  void: SyntaxKind.VoidKeyword,
  while: SyntaxKind.WhileKeyword,
  with: SyntaxKind.WithKeyword,
  yield: SyntaxKind.YieldKeyword,
  async: SyntaxKind.AsyncKeyword,
  await: SyntaxKind.AwaitKeyword,
  of: SyntaxKind.OfKeyword
};
var textToKeyword = new Map(Object.entries(textToKeywordObj));
var textToToken = new Map(Object.entries({
  ...textToKeywordObj,
  "{": SyntaxKind.OpenBraceToken,
  "}": SyntaxKind.CloseBraceToken,
  "(": SyntaxKind.OpenParenToken,
  ")": SyntaxKind.CloseParenToken,
  "[": SyntaxKind.OpenBracketToken,
  "]": SyntaxKind.CloseBracketToken,
  ".": SyntaxKind.DotToken,
  "...": SyntaxKind.DotDotDotToken,
  ";": SyntaxKind.SemicolonToken,
  ",": SyntaxKind.CommaToken,
  "<": SyntaxKind.LessThanToken,
  ">": SyntaxKind.GreaterThanToken,
  "<=": SyntaxKind.LessThanEqualsToken,
  ">=": SyntaxKind.GreaterThanEqualsToken,
  "==": SyntaxKind.EqualsEqualsToken,
  "!=": SyntaxKind.ExclamationEqualsToken,
  "===": SyntaxKind.EqualsEqualsEqualsToken,
  "!==": SyntaxKind.ExclamationEqualsEqualsToken,
  "=>": SyntaxKind.EqualsGreaterThanToken,
  "+": SyntaxKind.PlusToken,
  "-": SyntaxKind.MinusToken,
  "**": SyntaxKind.AsteriskAsteriskToken,
  "*": SyntaxKind.AsteriskToken,
  "/": SyntaxKind.SlashToken,
  "%": SyntaxKind.PercentToken,
  "++": SyntaxKind.PlusPlusToken,
  "--": SyntaxKind.MinusMinusToken,
  "<<": SyntaxKind.LessThanLessThanToken,
  "</": SyntaxKind.LessThanSlashToken,
  ">>": SyntaxKind.GreaterThanGreaterThanToken,
  ">>>": SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
  "&": SyntaxKind.AmpersandToken,
  "|": SyntaxKind.BarToken,
  "^": SyntaxKind.CaretToken,
  "!": SyntaxKind.ExclamationToken,
  "~": SyntaxKind.TildeToken,
  "&&": SyntaxKind.AmpersandAmpersandToken,
  "||": SyntaxKind.BarBarToken,
  "?": SyntaxKind.QuestionToken,
  "??": SyntaxKind.QuestionQuestionToken,
  "?.": SyntaxKind.QuestionDotToken,
  ":": SyntaxKind.ColonToken,
  "=": SyntaxKind.EqualsToken,
  "+=": SyntaxKind.PlusEqualsToken,
  "-=": SyntaxKind.MinusEqualsToken,
  "*=": SyntaxKind.AsteriskEqualsToken,
  "**=": SyntaxKind.AsteriskAsteriskEqualsToken,
  "/=": SyntaxKind.SlashEqualsToken,
  "%=": SyntaxKind.PercentEqualsToken,
  "<<=": SyntaxKind.LessThanLessThanEqualsToken,
  ">>=": SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ">>>=": SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  "&=": SyntaxKind.AmpersandEqualsToken,
  "|=": SyntaxKind.BarEqualsToken,
  "^=": SyntaxKind.CaretEqualsToken,
  "||=": SyntaxKind.BarBarEqualsToken,
  "&&=": SyntaxKind.AmpersandAmpersandEqualsToken,
  "??=": SyntaxKind.QuestionQuestionEqualsToken,
  "@": SyntaxKind.AtToken,
  "#": SyntaxKind.HashToken,
  "`": SyntaxKind.BacktickToken
}));
var charCodeToRegExpFlag = /* @__PURE__ */ new Map([
  [CharacterCodes.d, RegularExpressionFlags.HasIndices],
  [CharacterCodes.g, RegularExpressionFlags.Global],
  [CharacterCodes.i, RegularExpressionFlags.IgnoreCase],
  [CharacterCodes.m, RegularExpressionFlags.Multiline],
  [CharacterCodes.s, RegularExpressionFlags.DotAll],
  [CharacterCodes.u, RegularExpressionFlags.Unicode],
  [CharacterCodes.v, RegularExpressionFlags.UnicodeSets],
  [CharacterCodes.y, RegularExpressionFlags.Sticky]
]);
var unicodeESNextIdentifierStart = [65, 90, 97, 122, 170, 170, 181, 181, 186, 186, 192, 214, 216, 246, 248, 705, 710, 721, 736, 740, 748, 748, 750, 750, 880, 884, 886, 887, 890, 893, 895, 895, 902, 902, 904, 906, 908, 908, 910, 929, 931, 1013, 1015, 1153, 1162, 1327, 1329, 1366, 1369, 1369, 1376, 1416, 1488, 1514, 1519, 1522, 1568, 1610, 1646, 1647, 1649, 1747, 1749, 1749, 1765, 1766, 1774, 1775, 1786, 1788, 1791, 1791, 1808, 1808, 1810, 1839, 1869, 1957, 1969, 1969, 1994, 2026, 2036, 2037, 2042, 2042, 2048, 2069, 2074, 2074, 2084, 2084, 2088, 2088, 2112, 2136, 2144, 2154, 2160, 2183, 2185, 2190, 2208, 2249, 2308, 2361, 2365, 2365, 2384, 2384, 2392, 2401, 2417, 2432, 2437, 2444, 2447, 2448, 2451, 2472, 2474, 2480, 2482, 2482, 2486, 2489, 2493, 2493, 2510, 2510, 2524, 2525, 2527, 2529, 2544, 2545, 2556, 2556, 2565, 2570, 2575, 2576, 2579, 2600, 2602, 2608, 2610, 2611, 2613, 2614, 2616, 2617, 2649, 2652, 2654, 2654, 2674, 2676, 2693, 2701, 2703, 2705, 2707, 2728, 2730, 2736, 2738, 2739, 2741, 2745, 2749, 2749, 2768, 2768, 2784, 2785, 2809, 2809, 2821, 2828, 2831, 2832, 2835, 2856, 2858, 2864, 2866, 2867, 2869, 2873, 2877, 2877, 2908, 2909, 2911, 2913, 2929, 2929, 2947, 2947, 2949, 2954, 2958, 2960, 2962, 2965, 2969, 2970, 2972, 2972, 2974, 2975, 2979, 2980, 2984, 2986, 2990, 3001, 3024, 3024, 3077, 3084, 3086, 3088, 3090, 3112, 3114, 3129, 3133, 3133, 3160, 3162, 3165, 3165, 3168, 3169, 3200, 3200, 3205, 3212, 3214, 3216, 3218, 3240, 3242, 3251, 3253, 3257, 3261, 3261, 3293, 3294, 3296, 3297, 3313, 3314, 3332, 3340, 3342, 3344, 3346, 3386, 3389, 3389, 3406, 3406, 3412, 3414, 3423, 3425, 3450, 3455, 3461, 3478, 3482, 3505, 3507, 3515, 3517, 3517, 3520, 3526, 3585, 3632, 3634, 3635, 3648, 3654, 3713, 3714, 3716, 3716, 3718, 3722, 3724, 3747, 3749, 3749, 3751, 3760, 3762, 3763, 3773, 3773, 3776, 3780, 3782, 3782, 3804, 3807, 3840, 3840, 3904, 3911, 3913, 3948, 3976, 3980, 4096, 4138, 4159, 4159, 4176, 4181, 4186, 4189, 4193, 4193, 4197, 4198, 4206, 4208, 4213, 4225, 4238, 4238, 4256, 4293, 4295, 4295, 4301, 4301, 4304, 4346, 4348, 4680, 4682, 4685, 4688, 4694, 4696, 4696, 4698, 4701, 4704, 4744, 4746, 4749, 4752, 4784, 4786, 4789, 4792, 4798, 4800, 4800, 4802, 4805, 4808, 4822, 4824, 4880, 4882, 4885, 4888, 4954, 4992, 5007, 5024, 5109, 5112, 5117, 5121, 5740, 5743, 5759, 5761, 5786, 5792, 5866, 5870, 5880, 5888, 5905, 5919, 5937, 5952, 5969, 5984, 5996, 5998, 6e3, 6016, 6067, 6103, 6103, 6108, 6108, 6176, 6264, 6272, 6312, 6314, 6314, 6320, 6389, 6400, 6430, 6480, 6509, 6512, 6516, 6528, 6571, 6576, 6601, 6656, 6678, 6688, 6740, 6823, 6823, 6917, 6963, 6981, 6988, 7043, 7072, 7086, 7087, 7098, 7141, 7168, 7203, 7245, 7247, 7258, 7293, 7296, 7304, 7312, 7354, 7357, 7359, 7401, 7404, 7406, 7411, 7413, 7414, 7418, 7418, 7424, 7615, 7680, 7957, 7960, 7965, 7968, 8005, 8008, 8013, 8016, 8023, 8025, 8025, 8027, 8027, 8029, 8029, 8031, 8061, 8064, 8116, 8118, 8124, 8126, 8126, 8130, 8132, 8134, 8140, 8144, 8147, 8150, 8155, 8160, 8172, 8178, 8180, 8182, 8188, 8305, 8305, 8319, 8319, 8336, 8348, 8450, 8450, 8455, 8455, 8458, 8467, 8469, 8469, 8472, 8477, 8484, 8484, 8486, 8486, 8488, 8488, 8490, 8505, 8508, 8511, 8517, 8521, 8526, 8526, 8544, 8584, 11264, 11492, 11499, 11502, 11506, 11507, 11520, 11557, 11559, 11559, 11565, 11565, 11568, 11623, 11631, 11631, 11648, 11670, 11680, 11686, 11688, 11694, 11696, 11702, 11704, 11710, 11712, 11718, 11720, 11726, 11728, 11734, 11736, 11742, 12293, 12295, 12321, 12329, 12337, 12341, 12344, 12348, 12353, 12438, 12443, 12447, 12449, 12538, 12540, 12543, 12549, 12591, 12593, 12686, 12704, 12735, 12784, 12799, 13312, 19903, 19968, 42124, 42192, 42237, 42240, 42508, 42512, 42527, 42538, 42539, 42560, 42606, 42623, 42653, 42656, 42735, 42775, 42783, 42786, 42888, 42891, 42954, 42960, 42961, 42963, 42963, 42965, 42969, 42994, 43009, 43011, 43013, 43015, 43018, 43020, 43042, 43072, 43123, 43138, 43187, 43250, 43255, 43259, 43259, 43261, 43262, 43274, 43301, 43312, 43334, 43360, 43388, 43396, 43442, 43471, 43471, 43488, 43492, 43494, 43503, 43514, 43518, 43520, 43560, 43584, 43586, 43588, 43595, 43616, 43638, 43642, 43642, 43646, 43695, 43697, 43697, 43701, 43702, 43705, 43709, 43712, 43712, 43714, 43714, 43739, 43741, 43744, 43754, 43762, 43764, 43777, 43782, 43785, 43790, 43793, 43798, 43808, 43814, 43816, 43822, 43824, 43866, 43868, 43881, 43888, 44002, 44032, 55203, 55216, 55238, 55243, 55291, 63744, 64109, 64112, 64217, 64256, 64262, 64275, 64279, 64285, 64285, 64287, 64296, 64298, 64310, 64312, 64316, 64318, 64318, 64320, 64321, 64323, 64324, 64326, 64433, 64467, 64829, 64848, 64911, 64914, 64967, 65008, 65019, 65136, 65140, 65142, 65276, 65313, 65338, 65345, 65370, 65382, 65470, 65474, 65479, 65482, 65487, 65490, 65495, 65498, 65500, 65536, 65547, 65549, 65574, 65576, 65594, 65596, 65597, 65599, 65613, 65616, 65629, 65664, 65786, 65856, 65908, 66176, 66204, 66208, 66256, 66304, 66335, 66349, 66378, 66384, 66421, 66432, 66461, 66464, 66499, 66504, 66511, 66513, 66517, 66560, 66717, 66736, 66771, 66776, 66811, 66816, 66855, 66864, 66915, 66928, 66938, 66940, 66954, 66956, 66962, 66964, 66965, 66967, 66977, 66979, 66993, 66995, 67001, 67003, 67004, 67072, 67382, 67392, 67413, 67424, 67431, 67456, 67461, 67463, 67504, 67506, 67514, 67584, 67589, 67592, 67592, 67594, 67637, 67639, 67640, 67644, 67644, 67647, 67669, 67680, 67702, 67712, 67742, 67808, 67826, 67828, 67829, 67840, 67861, 67872, 67897, 67968, 68023, 68030, 68031, 68096, 68096, 68112, 68115, 68117, 68119, 68121, 68149, 68192, 68220, 68224, 68252, 68288, 68295, 68297, 68324, 68352, 68405, 68416, 68437, 68448, 68466, 68480, 68497, 68608, 68680, 68736, 68786, 68800, 68850, 68864, 68899, 69248, 69289, 69296, 69297, 69376, 69404, 69415, 69415, 69424, 69445, 69488, 69505, 69552, 69572, 69600, 69622, 69635, 69687, 69745, 69746, 69749, 69749, 69763, 69807, 69840, 69864, 69891, 69926, 69956, 69956, 69959, 69959, 69968, 70002, 70006, 70006, 70019, 70066, 70081, 70084, 70106, 70106, 70108, 70108, 70144, 70161, 70163, 70187, 70207, 70208, 70272, 70278, 70280, 70280, 70282, 70285, 70287, 70301, 70303, 70312, 70320, 70366, 70405, 70412, 70415, 70416, 70419, 70440, 70442, 70448, 70450, 70451, 70453, 70457, 70461, 70461, 70480, 70480, 70493, 70497, 70656, 70708, 70727, 70730, 70751, 70753, 70784, 70831, 70852, 70853, 70855, 70855, 71040, 71086, 71128, 71131, 71168, 71215, 71236, 71236, 71296, 71338, 71352, 71352, 71424, 71450, 71488, 71494, 71680, 71723, 71840, 71903, 71935, 71942, 71945, 71945, 71948, 71955, 71957, 71958, 71960, 71983, 71999, 71999, 72001, 72001, 72096, 72103, 72106, 72144, 72161, 72161, 72163, 72163, 72192, 72192, 72203, 72242, 72250, 72250, 72272, 72272, 72284, 72329, 72349, 72349, 72368, 72440, 72704, 72712, 72714, 72750, 72768, 72768, 72818, 72847, 72960, 72966, 72968, 72969, 72971, 73008, 73030, 73030, 73056, 73061, 73063, 73064, 73066, 73097, 73112, 73112, 73440, 73458, 73474, 73474, 73476, 73488, 73490, 73523, 73648, 73648, 73728, 74649, 74752, 74862, 74880, 75075, 77712, 77808, 77824, 78895, 78913, 78918, 82944, 83526, 92160, 92728, 92736, 92766, 92784, 92862, 92880, 92909, 92928, 92975, 92992, 92995, 93027, 93047, 93053, 93071, 93760, 93823, 93952, 94026, 94032, 94032, 94099, 94111, 94176, 94177, 94179, 94179, 94208, 100343, 100352, 101589, 101632, 101640, 110576, 110579, 110581, 110587, 110589, 110590, 110592, 110882, 110898, 110898, 110928, 110930, 110933, 110933, 110948, 110951, 110960, 111355, 113664, 113770, 113776, 113788, 113792, 113800, 113808, 113817, 119808, 119892, 119894, 119964, 119966, 119967, 119970, 119970, 119973, 119974, 119977, 119980, 119982, 119993, 119995, 119995, 119997, 120003, 120005, 120069, 120071, 120074, 120077, 120084, 120086, 120092, 120094, 120121, 120123, 120126, 120128, 120132, 120134, 120134, 120138, 120144, 120146, 120485, 120488, 120512, 120514, 120538, 120540, 120570, 120572, 120596, 120598, 120628, 120630, 120654, 120656, 120686, 120688, 120712, 120714, 120744, 120746, 120770, 120772, 120779, 122624, 122654, 122661, 122666, 122928, 122989, 123136, 123180, 123191, 123197, 123214, 123214, 123536, 123565, 123584, 123627, 124112, 124139, 124896, 124902, 124904, 124907, 124909, 124910, 124912, 124926, 124928, 125124, 125184, 125251, 125259, 125259, 126464, 126467, 126469, 126495, 126497, 126498, 126500, 126500, 126503, 126503, 126505, 126514, 126516, 126519, 126521, 126521, 126523, 126523, 126530, 126530, 126535, 126535, 126537, 126537, 126539, 126539, 126541, 126543, 126545, 126546, 126548, 126548, 126551, 126551, 126553, 126553, 126555, 126555, 126557, 126557, 126559, 126559, 126561, 126562, 126564, 126564, 126567, 126570, 126572, 126578, 126580, 126583, 126585, 126588, 126590, 126590, 126592, 126601, 126603, 126619, 126625, 126627, 126629, 126633, 126635, 126651, 131072, 173791, 173824, 177977, 177984, 178205, 178208, 183969, 183984, 191456, 191472, 192093, 194560, 195101, 196608, 201546, 201552, 205743];
var unicodeESNextIdentifierPart = [48, 57, 65, 90, 95, 95, 97, 122, 170, 170, 181, 181, 183, 183, 186, 186, 192, 214, 216, 246, 248, 705, 710, 721, 736, 740, 748, 748, 750, 750, 768, 884, 886, 887, 890, 893, 895, 895, 902, 906, 908, 908, 910, 929, 931, 1013, 1015, 1153, 1155, 1159, 1162, 1327, 1329, 1366, 1369, 1369, 1376, 1416, 1425, 1469, 1471, 1471, 1473, 1474, 1476, 1477, 1479, 1479, 1488, 1514, 1519, 1522, 1552, 1562, 1568, 1641, 1646, 1747, 1749, 1756, 1759, 1768, 1770, 1788, 1791, 1791, 1808, 1866, 1869, 1969, 1984, 2037, 2042, 2042, 2045, 2045, 2048, 2093, 2112, 2139, 2144, 2154, 2160, 2183, 2185, 2190, 2200, 2273, 2275, 2403, 2406, 2415, 2417, 2435, 2437, 2444, 2447, 2448, 2451, 2472, 2474, 2480, 2482, 2482, 2486, 2489, 2492, 2500, 2503, 2504, 2507, 2510, 2519, 2519, 2524, 2525, 2527, 2531, 2534, 2545, 2556, 2556, 2558, 2558, 2561, 2563, 2565, 2570, 2575, 2576, 2579, 2600, 2602, 2608, 2610, 2611, 2613, 2614, 2616, 2617, 2620, 2620, 2622, 2626, 2631, 2632, 2635, 2637, 2641, 2641, 2649, 2652, 2654, 2654, 2662, 2677, 2689, 2691, 2693, 2701, 2703, 2705, 2707, 2728, 2730, 2736, 2738, 2739, 2741, 2745, 2748, 2757, 2759, 2761, 2763, 2765, 2768, 2768, 2784, 2787, 2790, 2799, 2809, 2815, 2817, 2819, 2821, 2828, 2831, 2832, 2835, 2856, 2858, 2864, 2866, 2867, 2869, 2873, 2876, 2884, 2887, 2888, 2891, 2893, 2901, 2903, 2908, 2909, 2911, 2915, 2918, 2927, 2929, 2929, 2946, 2947, 2949, 2954, 2958, 2960, 2962, 2965, 2969, 2970, 2972, 2972, 2974, 2975, 2979, 2980, 2984, 2986, 2990, 3001, 3006, 3010, 3014, 3016, 3018, 3021, 3024, 3024, 3031, 3031, 3046, 3055, 3072, 3084, 3086, 3088, 3090, 3112, 3114, 3129, 3132, 3140, 3142, 3144, 3146, 3149, 3157, 3158, 3160, 3162, 3165, 3165, 3168, 3171, 3174, 3183, 3200, 3203, 3205, 3212, 3214, 3216, 3218, 3240, 3242, 3251, 3253, 3257, 3260, 3268, 3270, 3272, 3274, 3277, 3285, 3286, 3293, 3294, 3296, 3299, 3302, 3311, 3313, 3315, 3328, 3340, 3342, 3344, 3346, 3396, 3398, 3400, 3402, 3406, 3412, 3415, 3423, 3427, 3430, 3439, 3450, 3455, 3457, 3459, 3461, 3478, 3482, 3505, 3507, 3515, 3517, 3517, 3520, 3526, 3530, 3530, 3535, 3540, 3542, 3542, 3544, 3551, 3558, 3567, 3570, 3571, 3585, 3642, 3648, 3662, 3664, 3673, 3713, 3714, 3716, 3716, 3718, 3722, 3724, 3747, 3749, 3749, 3751, 3773, 3776, 3780, 3782, 3782, 3784, 3790, 3792, 3801, 3804, 3807, 3840, 3840, 3864, 3865, 3872, 3881, 3893, 3893, 3895, 3895, 3897, 3897, 3902, 3911, 3913, 3948, 3953, 3972, 3974, 3991, 3993, 4028, 4038, 4038, 4096, 4169, 4176, 4253, 4256, 4293, 4295, 4295, 4301, 4301, 4304, 4346, 4348, 4680, 4682, 4685, 4688, 4694, 4696, 4696, 4698, 4701, 4704, 4744, 4746, 4749, 4752, 4784, 4786, 4789, 4792, 4798, 4800, 4800, 4802, 4805, 4808, 4822, 4824, 4880, 4882, 4885, 4888, 4954, 4957, 4959, 4969, 4977, 4992, 5007, 5024, 5109, 5112, 5117, 5121, 5740, 5743, 5759, 5761, 5786, 5792, 5866, 5870, 5880, 5888, 5909, 5919, 5940, 5952, 5971, 5984, 5996, 5998, 6e3, 6002, 6003, 6016, 6099, 6103, 6103, 6108, 6109, 6112, 6121, 6155, 6157, 6159, 6169, 6176, 6264, 6272, 6314, 6320, 6389, 6400, 6430, 6432, 6443, 6448, 6459, 6470, 6509, 6512, 6516, 6528, 6571, 6576, 6601, 6608, 6618, 6656, 6683, 6688, 6750, 6752, 6780, 6783, 6793, 6800, 6809, 6823, 6823, 6832, 6845, 6847, 6862, 6912, 6988, 6992, 7001, 7019, 7027, 7040, 7155, 7168, 7223, 7232, 7241, 7245, 7293, 7296, 7304, 7312, 7354, 7357, 7359, 7376, 7378, 7380, 7418, 7424, 7957, 7960, 7965, 7968, 8005, 8008, 8013, 8016, 8023, 8025, 8025, 8027, 8027, 8029, 8029, 8031, 8061, 8064, 8116, 8118, 8124, 8126, 8126, 8130, 8132, 8134, 8140, 8144, 8147, 8150, 8155, 8160, 8172, 8178, 8180, 8182, 8188, 8204, 8205, 8255, 8256, 8276, 8276, 8305, 8305, 8319, 8319, 8336, 8348, 8400, 8412, 8417, 8417, 8421, 8432, 8450, 8450, 8455, 8455, 8458, 8467, 8469, 8469, 8472, 8477, 8484, 8484, 8486, 8486, 8488, 8488, 8490, 8505, 8508, 8511, 8517, 8521, 8526, 8526, 8544, 8584, 11264, 11492, 11499, 11507, 11520, 11557, 11559, 11559, 11565, 11565, 11568, 11623, 11631, 11631, 11647, 11670, 11680, 11686, 11688, 11694, 11696, 11702, 11704, 11710, 11712, 11718, 11720, 11726, 11728, 11734, 11736, 11742, 11744, 11775, 12293, 12295, 12321, 12335, 12337, 12341, 12344, 12348, 12353, 12438, 12441, 12447, 12449, 12543, 12549, 12591, 12593, 12686, 12704, 12735, 12784, 12799, 13312, 19903, 19968, 42124, 42192, 42237, 42240, 42508, 42512, 42539, 42560, 42607, 42612, 42621, 42623, 42737, 42775, 42783, 42786, 42888, 42891, 42954, 42960, 42961, 42963, 42963, 42965, 42969, 42994, 43047, 43052, 43052, 43072, 43123, 43136, 43205, 43216, 43225, 43232, 43255, 43259, 43259, 43261, 43309, 43312, 43347, 43360, 43388, 43392, 43456, 43471, 43481, 43488, 43518, 43520, 43574, 43584, 43597, 43600, 43609, 43616, 43638, 43642, 43714, 43739, 43741, 43744, 43759, 43762, 43766, 43777, 43782, 43785, 43790, 43793, 43798, 43808, 43814, 43816, 43822, 43824, 43866, 43868, 43881, 43888, 44010, 44012, 44013, 44016, 44025, 44032, 55203, 55216, 55238, 55243, 55291, 63744, 64109, 64112, 64217, 64256, 64262, 64275, 64279, 64285, 64296, 64298, 64310, 64312, 64316, 64318, 64318, 64320, 64321, 64323, 64324, 64326, 64433, 64467, 64829, 64848, 64911, 64914, 64967, 65008, 65019, 65024, 65039, 65056, 65071, 65075, 65076, 65101, 65103, 65136, 65140, 65142, 65276, 65296, 65305, 65313, 65338, 65343, 65343, 65345, 65370, 65381, 65470, 65474, 65479, 65482, 65487, 65490, 65495, 65498, 65500, 65536, 65547, 65549, 65574, 65576, 65594, 65596, 65597, 65599, 65613, 65616, 65629, 65664, 65786, 65856, 65908, 66045, 66045, 66176, 66204, 66208, 66256, 66272, 66272, 66304, 66335, 66349, 66378, 66384, 66426, 66432, 66461, 66464, 66499, 66504, 66511, 66513, 66517, 66560, 66717, 66720, 66729, 66736, 66771, 66776, 66811, 66816, 66855, 66864, 66915, 66928, 66938, 66940, 66954, 66956, 66962, 66964, 66965, 66967, 66977, 66979, 66993, 66995, 67001, 67003, 67004, 67072, 67382, 67392, 67413, 67424, 67431, 67456, 67461, 67463, 67504, 67506, 67514, 67584, 67589, 67592, 67592, 67594, 67637, 67639, 67640, 67644, 67644, 67647, 67669, 67680, 67702, 67712, 67742, 67808, 67826, 67828, 67829, 67840, 67861, 67872, 67897, 67968, 68023, 68030, 68031, 68096, 68099, 68101, 68102, 68108, 68115, 68117, 68119, 68121, 68149, 68152, 68154, 68159, 68159, 68192, 68220, 68224, 68252, 68288, 68295, 68297, 68326, 68352, 68405, 68416, 68437, 68448, 68466, 68480, 68497, 68608, 68680, 68736, 68786, 68800, 68850, 68864, 68903, 68912, 68921, 69248, 69289, 69291, 69292, 69296, 69297, 69373, 69404, 69415, 69415, 69424, 69456, 69488, 69509, 69552, 69572, 69600, 69622, 69632, 69702, 69734, 69749, 69759, 69818, 69826, 69826, 69840, 69864, 69872, 69881, 69888, 69940, 69942, 69951, 69956, 69959, 69968, 70003, 70006, 70006, 70016, 70084, 70089, 70092, 70094, 70106, 70108, 70108, 70144, 70161, 70163, 70199, 70206, 70209, 70272, 70278, 70280, 70280, 70282, 70285, 70287, 70301, 70303, 70312, 70320, 70378, 70384, 70393, 70400, 70403, 70405, 70412, 70415, 70416, 70419, 70440, 70442, 70448, 70450, 70451, 70453, 70457, 70459, 70468, 70471, 70472, 70475, 70477, 70480, 70480, 70487, 70487, 70493, 70499, 70502, 70508, 70512, 70516, 70656, 70730, 70736, 70745, 70750, 70753, 70784, 70853, 70855, 70855, 70864, 70873, 71040, 71093, 71096, 71104, 71128, 71133, 71168, 71232, 71236, 71236, 71248, 71257, 71296, 71352, 71360, 71369, 71424, 71450, 71453, 71467, 71472, 71481, 71488, 71494, 71680, 71738, 71840, 71913, 71935, 71942, 71945, 71945, 71948, 71955, 71957, 71958, 71960, 71989, 71991, 71992, 71995, 72003, 72016, 72025, 72096, 72103, 72106, 72151, 72154, 72161, 72163, 72164, 72192, 72254, 72263, 72263, 72272, 72345, 72349, 72349, 72368, 72440, 72704, 72712, 72714, 72758, 72760, 72768, 72784, 72793, 72818, 72847, 72850, 72871, 72873, 72886, 72960, 72966, 72968, 72969, 72971, 73014, 73018, 73018, 73020, 73021, 73023, 73031, 73040, 73049, 73056, 73061, 73063, 73064, 73066, 73102, 73104, 73105, 73107, 73112, 73120, 73129, 73440, 73462, 73472, 73488, 73490, 73530, 73534, 73538, 73552, 73561, 73648, 73648, 73728, 74649, 74752, 74862, 74880, 75075, 77712, 77808, 77824, 78895, 78912, 78933, 82944, 83526, 92160, 92728, 92736, 92766, 92768, 92777, 92784, 92862, 92864, 92873, 92880, 92909, 92912, 92916, 92928, 92982, 92992, 92995, 93008, 93017, 93027, 93047, 93053, 93071, 93760, 93823, 93952, 94026, 94031, 94087, 94095, 94111, 94176, 94177, 94179, 94180, 94192, 94193, 94208, 100343, 100352, 101589, 101632, 101640, 110576, 110579, 110581, 110587, 110589, 110590, 110592, 110882, 110898, 110898, 110928, 110930, 110933, 110933, 110948, 110951, 110960, 111355, 113664, 113770, 113776, 113788, 113792, 113800, 113808, 113817, 113821, 113822, 118528, 118573, 118576, 118598, 119141, 119145, 119149, 119154, 119163, 119170, 119173, 119179, 119210, 119213, 119362, 119364, 119808, 119892, 119894, 119964, 119966, 119967, 119970, 119970, 119973, 119974, 119977, 119980, 119982, 119993, 119995, 119995, 119997, 120003, 120005, 120069, 120071, 120074, 120077, 120084, 120086, 120092, 120094, 120121, 120123, 120126, 120128, 120132, 120134, 120134, 120138, 120144, 120146, 120485, 120488, 120512, 120514, 120538, 120540, 120570, 120572, 120596, 120598, 120628, 120630, 120654, 120656, 120686, 120688, 120712, 120714, 120744, 120746, 120770, 120772, 120779, 120782, 120831, 121344, 121398, 121403, 121452, 121461, 121461, 121476, 121476, 121499, 121503, 121505, 121519, 122624, 122654, 122661, 122666, 122880, 122886, 122888, 122904, 122907, 122913, 122915, 122916, 122918, 122922, 122928, 122989, 123023, 123023, 123136, 123180, 123184, 123197, 123200, 123209, 123214, 123214, 123536, 123566, 123584, 123641, 124112, 124153, 124896, 124902, 124904, 124907, 124909, 124910, 124912, 124926, 124928, 125124, 125136, 125142, 125184, 125259, 125264, 125273, 126464, 126467, 126469, 126495, 126497, 126498, 126500, 126500, 126503, 126503, 126505, 126514, 126516, 126519, 126521, 126521, 126523, 126523, 126530, 126530, 126535, 126535, 126537, 126537, 126539, 126539, 126541, 126543, 126545, 126546, 126548, 126548, 126551, 126551, 126553, 126553, 126555, 126555, 126557, 126557, 126559, 126559, 126561, 126562, 126564, 126564, 126567, 126570, 126572, 126578, 126580, 126583, 126585, 126588, 126590, 126590, 126592, 126601, 126603, 126619, 126625, 126627, 126629, 126633, 126635, 126651, 130032, 130041, 131072, 173791, 173824, 177977, 177984, 178205, 178208, 183969, 183984, 191456, 191472, 192093, 194560, 195101, 196608, 201546, 201552, 205743, 917760, 917999];
var commentDirectiveRegExSingleLine = /^\/\/\/?\s*@(ts-expect-error|ts-ignore)/;
var commentDirectiveRegExMultiLine = /^(?:\/|\*)*\s*@(ts-expect-error|ts-ignore)/;
var jsDocTagTerminators = /* @__PURE__ */ new Set([" ", "	", "\n", "\r", "}", "*"]);
function hasJSDocTag(text, offset, ...tags) {
  for (const tag of tags) {
    if (text.startsWith(tag, offset)) {
      if (offset + tag.length === text.length) {
        return true;
      }
      if (jsDocTagTerminators.has(text[offset + tag.length])) {
        return true;
      }
    }
  }
  return false;
}
function scanJSDocCommentForTags(text, tokenFlags) {
  let offset = 0;
  while (true) {
    const i = text.indexOf("@", offset);
    if (i < 0) {
      return tokenFlags;
    }
    offset = i + 1;
    if (!(tokenFlags & TokenFlags.PrecedingJSDocWithDeprecated) && hasJSDocTag(text, offset, "deprecated")) {
      tokenFlags |= TokenFlags.PrecedingJSDocWithDeprecated;
    }
    if (!(tokenFlags & TokenFlags.PrecedingJSDocWithSeeOrLink) && hasJSDocTag(text, offset, "see", "link", "linkcode", "linkplain")) {
      tokenFlags |= TokenFlags.PrecedingJSDocWithSeeOrLink;
    }
    if ((tokenFlags & (TokenFlags.PrecedingJSDocWithDeprecated | TokenFlags.PrecedingJSDocWithSeeOrLink)) === (TokenFlags.PrecedingJSDocWithDeprecated | TokenFlags.PrecedingJSDocWithSeeOrLink)) {
      return tokenFlags;
    }
  }
}
function lookupInUnicodeMap(code, map) {
  if (code < map[0]) {
    return false;
  }
  let lo = 0;
  let hi = map.length;
  let mid;
  while (lo + 1 < hi) {
    mid = lo + (hi - lo) / 2;
    mid -= mid % 2;
    if (map[mid] <= code && code <= map[mid + 1]) {
      return true;
    }
    if (code < map[mid]) {
      hi = mid;
    } else {
      lo = mid + 2;
    }
  }
  return false;
}
function isUnicodeIdentifierStart(code) {
  return lookupInUnicodeMap(code, unicodeESNextIdentifierStart);
}
function isUnicodeIdentifierPart(code) {
  return lookupInUnicodeMap(code, unicodeESNextIdentifierPart);
}
function makeReverseMap(source) {
  const result = [];
  source.forEach((value, name) => {
    result[value] = name;
  });
  return result;
}
var tokenStrings = makeReverseMap(textToToken);
function computeLineStarts(text) {
  const result = [];
  let pos = 0;
  let lineStart = 0;
  while (pos < text.length) {
    const ch = text.charCodeAt(pos);
    pos++;
    switch (ch) {
      case CharacterCodes.carriageReturn:
        if (text.charCodeAt(pos) === CharacterCodes.lineFeed) {
          pos++;
        }
      // falls through
      case CharacterCodes.lineFeed:
        result.push(lineStart);
        lineStart = pos;
        break;
      default:
        if (ch > CharacterCodes.maxAsciiCharacter && isLineBreak(ch)) {
          result.push(lineStart);
          lineStart = pos;
        }
        break;
    }
  }
  result.push(lineStart);
  return result;
}
function isWhiteSpaceLike(ch) {
  return isWhiteSpaceSingleLine(ch) || isLineBreak(ch);
}
function isWhiteSpaceSingleLine(ch) {
  return ch === CharacterCodes.space || ch === CharacterCodes.tab || ch === CharacterCodes.verticalTab || ch === CharacterCodes.formFeed || ch === CharacterCodes.nonBreakingSpace || ch === CharacterCodes.nextLine || ch === CharacterCodes.ogham || ch >= CharacterCodes.enQuad && ch <= CharacterCodes.zeroWidthSpace || ch === CharacterCodes.narrowNoBreakSpace || ch === CharacterCodes.mathematicalSpace || ch === CharacterCodes.ideographicSpace || ch === CharacterCodes.byteOrderMark;
}
function isLineBreak(ch) {
  return ch === CharacterCodes.lineFeed || ch === CharacterCodes.carriageReturn || ch === CharacterCodes.lineSeparator || ch === CharacterCodes.paragraphSeparator;
}
function isDigit(ch) {
  return ch >= CharacterCodes._0 && ch <= CharacterCodes._9;
}
function isHexDigit(ch) {
  return isDigit(ch) || ch >= CharacterCodes.A && ch <= CharacterCodes.F || ch >= CharacterCodes.a && ch <= CharacterCodes.f;
}
function isOctalDigit(ch) {
  return ch >= CharacterCodes._0 && ch <= CharacterCodes._7;
}
function skipTrivia(text, pos, stopAfterLineBreak, stopAtComments, inJSDoc) {
  if (pos < 0) {
    return pos;
  }
  let canConsumeStar = false;
  while (true) {
    const ch = text.charCodeAt(pos);
    switch (ch) {
      case CharacterCodes.carriageReturn:
        if (text.charCodeAt(pos + 1) === CharacterCodes.lineFeed) {
          pos++;
        }
      // falls through
      case CharacterCodes.lineFeed:
        pos++;
        if (stopAfterLineBreak) {
          return pos;
        }
        canConsumeStar = !!inJSDoc;
        continue;
      case CharacterCodes.tab:
      case CharacterCodes.verticalTab:
      case CharacterCodes.formFeed:
      case CharacterCodes.space:
        pos++;
        continue;
      case CharacterCodes.slash:
        if (stopAtComments) {
          break;
        }
        if (text.charCodeAt(pos + 1) === CharacterCodes.slash) {
          pos += 2;
          while (pos < text.length) {
            if (isLineBreak(text.charCodeAt(pos))) {
              break;
            }
            pos++;
          }
          canConsumeStar = false;
          continue;
        }
        if (text.charCodeAt(pos + 1) === CharacterCodes.asterisk) {
          pos += 2;
          while (pos < text.length) {
            if (text.charCodeAt(pos) === CharacterCodes.asterisk && text.charCodeAt(pos + 1) === CharacterCodes.slash) {
              pos += 2;
              break;
            }
            pos++;
          }
          canConsumeStar = false;
          continue;
        }
        break;
      case CharacterCodes.lessThan:
      case CharacterCodes.bar:
      case CharacterCodes.equals:
      case CharacterCodes.greaterThan:
        if (isConflictMarkerTrivia(text, pos)) {
          pos = scanConflictMarkerTrivia(text, pos);
          canConsumeStar = false;
          continue;
        }
        break;
      case CharacterCodes.hash:
        if (pos === 0 && isShebangTrivia(text, pos)) {
          pos = scanShebangTrivia(text, pos);
          continue;
        }
        break;
      case CharacterCodes.asterisk:
        if (canConsumeStar) {
          pos++;
          canConsumeStar = false;
          continue;
        }
        break;
      default:
        if (ch > CharacterCodes.maxAsciiCharacter && isWhiteSpaceLike(ch)) {
          pos++;
          continue;
        }
        break;
    }
    return pos;
  }
}
function isConflictMarkerTrivia(text, pos) {
  if (pos >= text.length) {
    return false;
  }
  const ch = text.charCodeAt(pos);
  if (pos === 0 || isLineBreak(text.charCodeAt(pos - 1))) {
    if (ch === CharacterCodes.lessThan || ch === CharacterCodes.greaterThan || ch === CharacterCodes.equals) {
      if (pos + 6 < text.length && text.charCodeAt(pos + 1) === ch && text.charCodeAt(pos + 2) === ch && text.charCodeAt(pos + 3) === ch && text.charCodeAt(pos + 4) === ch && text.charCodeAt(pos + 5) === ch && text.charCodeAt(pos + 6) === ch) {
        return ch === CharacterCodes.equals || text.charCodeAt(pos + 7) === CharacterCodes.space;
      }
    }
    if (ch === CharacterCodes.bar && pos + 6 < text.length && text.charCodeAt(pos + 1) === ch && text.charCodeAt(pos + 2) === ch && text.charCodeAt(pos + 3) === ch && text.charCodeAt(pos + 4) === ch && text.charCodeAt(pos + 5) === ch && text.charCodeAt(pos + 6) === ch) {
      return true;
    }
  }
  return false;
}
function scanConflictMarkerTrivia(text, pos) {
  const ch = text.charCodeAt(pos);
  const len = text.length;
  if (ch === CharacterCodes.lessThan || ch === CharacterCodes.greaterThan) {
    while (pos < len && !isLineBreak(text.charCodeAt(pos))) {
      pos++;
    }
  } else {
    pos += 7;
    while (pos < len) {
      const currentChar = text.charCodeAt(pos);
      if ((currentChar === CharacterCodes.equals || currentChar === CharacterCodes.greaterThan) && isConflictMarkerTrivia(text, pos)) {
        break;
      }
      pos++;
    }
  }
  return pos;
}
function isShebangTrivia(text, pos) {
  return pos === 0 && text.charCodeAt(0) === CharacterCodes.hash && text.charCodeAt(1) === CharacterCodes.exclamation;
}
function scanShebangTrivia(text, pos) {
  pos += 2;
  while (pos < text.length) {
    if (isLineBreak(text.charCodeAt(pos))) {
      break;
    }
    pos++;
  }
  return pos;
}
function iterateCommentRanges(reduce, text, pos, trailing, cb, state, initial) {
  let pendingPos;
  let pendingEnd;
  let pendingKind;
  let pendingHasTrailingNewLine;
  let hasPendingCommentRange = false;
  let collecting = trailing;
  let accumulator = initial;
  if (pos === 0) {
    collecting = true;
    const shebang = getShebang(text);
    if (shebang) {
      pos = shebang.length;
    }
  }
  scan: while (pos >= 0 && pos < text.length) {
    const ch = text.charCodeAt(pos);
    switch (ch) {
      case CharacterCodes.carriageReturn:
        if (text.charCodeAt(pos + 1) === CharacterCodes.lineFeed) {
          pos++;
        }
      // falls through
      case CharacterCodes.lineFeed:
        pos++;
        if (trailing) {
          break scan;
        }
        collecting = true;
        if (hasPendingCommentRange) {
          pendingHasTrailingNewLine = true;
        }
        continue;
      case CharacterCodes.tab:
      case CharacterCodes.verticalTab:
      case CharacterCodes.formFeed:
      case CharacterCodes.space:
        pos++;
        continue;
      case CharacterCodes.slash:
        const nextChar = text.charCodeAt(pos + 1);
        let hasTrailingNewLine = false;
        if (nextChar === CharacterCodes.slash || nextChar === CharacterCodes.asterisk) {
          const kind = nextChar === CharacterCodes.slash ? SyntaxKind.SingleLineCommentTrivia : SyntaxKind.MultiLineCommentTrivia;
          const startPos = pos;
          pos += 2;
          if (nextChar === CharacterCodes.slash) {
            while (pos < text.length) {
              if (isLineBreak(text.charCodeAt(pos))) {
                hasTrailingNewLine = true;
                break;
              }
              pos++;
            }
          } else {
            while (pos < text.length) {
              if (text.charCodeAt(pos) === CharacterCodes.asterisk && text.charCodeAt(pos + 1) === CharacterCodes.slash) {
                pos += 2;
                break;
              }
              pos++;
            }
          }
          if (collecting) {
            if (hasPendingCommentRange) {
              accumulator = cb(pendingPos, pendingEnd, pendingKind, pendingHasTrailingNewLine, state, accumulator);
              if (!reduce && accumulator) {
                return accumulator;
              }
            }
            pendingPos = startPos;
            pendingEnd = pos;
            pendingKind = kind;
            pendingHasTrailingNewLine = hasTrailingNewLine;
            hasPendingCommentRange = true;
          }
          continue;
        }
        break scan;
      default:
        if (ch > CharacterCodes.maxAsciiCharacter && isWhiteSpaceLike(ch)) {
          if (hasPendingCommentRange && isLineBreak(ch)) {
            pendingHasTrailingNewLine = true;
          }
          pos++;
          continue;
        }
        break scan;
    }
  }
  if (hasPendingCommentRange) {
    accumulator = cb(pendingPos, pendingEnd, pendingKind, pendingHasTrailingNewLine, state, accumulator);
  }
  return accumulator;
}
function appendCommentRange(pos, end, kind, hasTrailingNewLine, _state, comments = []) {
  comments.push({ kind, pos, end, hasTrailingNewLine });
  return comments;
}
function reduceEachLeadingCommentRange(text, pos, cb, state, initial) {
  return iterateCommentRanges(
    /*reduce*/
    true,
    text,
    pos,
    /*trailing*/
    false,
    cb,
    state,
    initial
  );
}
function getLeadingCommentRanges(text, pos) {
  return reduceEachLeadingCommentRange(
    text,
    pos,
    appendCommentRange,
    /*state*/
    void 0,
    /*initial*/
    void 0
  );
}
function getShebang(text) {
  const shebang = /^#!.*/;
  if (isShebangTrivia(text, 0)) {
    const match = shebang.exec(text);
    if (match) {
      return match[0];
    }
  }
  return void 0;
}
function isIdentifierStart(ch, _languageVersion) {
  return ch >= CharacterCodes.A && ch <= CharacterCodes.Z || ch >= CharacterCodes.a && ch <= CharacterCodes.z || ch === CharacterCodes.$ || ch === CharacterCodes._ || ch > CharacterCodes.maxAsciiCharacter && isUnicodeIdentifierStart(ch);
}
function isIdentifierPart(ch, _languageVersion, identifierVariant) {
  return ch >= CharacterCodes.A && ch <= CharacterCodes.Z || ch >= CharacterCodes.a && ch <= CharacterCodes.z || ch >= CharacterCodes._0 && ch <= CharacterCodes._9 || ch === CharacterCodes.$ || ch === CharacterCodes._ || // "-" and ":" are valid in JSX Identifiers
  (identifierVariant === LanguageVariant.JSX ? ch === CharacterCodes.minus || ch === CharacterCodes.colon : false) || ch > CharacterCodes.maxAsciiCharacter && isUnicodeIdentifierPart(ch);
}
function codePointAt(s, i) {
  return s.codePointAt(i);
}
function charSize(ch) {
  if (ch >= 65536) {
    return 2;
  }
  if (ch === CharacterCodes.EOF) {
    return 0;
  }
  return 1;
}
function utf16EncodeAsString(codePoint) {
  return String.fromCodePoint(codePoint);
}
function parsePseudoBigInt(stringValue) {
  let log2Base;
  switch (stringValue.charCodeAt(1)) {
    case CharacterCodes.b:
    case CharacterCodes.B:
      log2Base = 1;
      break;
    case CharacterCodes.o:
    case CharacterCodes.O:
      log2Base = 3;
      break;
    case CharacterCodes.x:
    case CharacterCodes.X:
      log2Base = 4;
      break;
    default:
      const nIndex = stringValue.length - 1;
      let nonZeroStart = 0;
      while (stringValue.charCodeAt(nonZeroStart) === CharacterCodes._0) {
        nonZeroStart++;
      }
      return stringValue.slice(nonZeroStart, nIndex) || "0";
  }
  const startIndex = 2;
  const endIndex = stringValue.length - 1;
  const bitsNeeded = (endIndex - startIndex) * log2Base;
  const segments = new Uint16Array((bitsNeeded >>> 4) + (bitsNeeded & 15 ? 1 : 0));
  for (let i = endIndex - 1, bitOffset = 0; i >= startIndex; i--, bitOffset += log2Base) {
    const segment = bitOffset >>> 4;
    const digitChar = stringValue.charCodeAt(i);
    const digit = digitChar <= CharacterCodes._9 ? digitChar - CharacterCodes._0 : 10 + digitChar - (digitChar <= CharacterCodes.F ? CharacterCodes.A : CharacterCodes.a);
    const shiftedDigit = digit << (bitOffset & 15);
    segments[segment] |= shiftedDigit;
    const residual = shiftedDigit >>> 16;
    if (residual)
      segments[segment + 1] |= residual;
  }
  let base10Value = "";
  let firstNonzeroSegment = segments.length - 1;
  let segmentsRemaining = true;
  while (segmentsRemaining) {
    let mod10 = 0;
    segmentsRemaining = false;
    for (let segment = firstNonzeroSegment; segment >= 0; segment--) {
      const newSegment = mod10 << 16 | segments[segment];
      const segmentValue = newSegment / 10 | 0;
      segments[segment] = segmentValue;
      mod10 = newSegment - segmentValue * 10;
      if (segmentValue && !segmentsRemaining) {
        firstNonzeroSegment = segment;
        segmentsRemaining = true;
      }
    }
    base10Value = mod10 + base10Value;
  }
  return base10Value;
}
function createScanner(skipTrivia2, languageVariant = LanguageVariant.Standard, textInitial, start, length) {
  var text = textInitial;
  var pos;
  var end;
  var fullStartPos;
  var tokenStart;
  var token;
  var tokenValue;
  var tokenFlags;
  var commentDirectives;
  var skipJsDocLeadingAsterisks = 0;
  setText(text, start, length);
  var scanner = {
    getTokenFullStart: () => fullStartPos,
    getTokenEnd: () => pos,
    getToken: () => token,
    getTokenStart: () => tokenStart,
    getTokenText: () => text.substring(tokenStart, pos),
    getTokenValue: () => tokenValue,
    hasUnicodeEscape: () => (tokenFlags & TokenFlags.UnicodeEscape) !== 0,
    hasExtendedUnicodeEscape: () => (tokenFlags & TokenFlags.ExtendedUnicodeEscape) !== 0,
    hasPrecedingLineBreak: () => (tokenFlags & TokenFlags.PrecedingLineBreak) !== 0,
    hasPrecedingJSDocComment: () => (tokenFlags & TokenFlags.PrecedingJSDocComment) !== 0,
    hasPrecedingJSDocLeadingAsterisks: () => (tokenFlags & TokenFlags.PrecedingJSDocLeadingAsterisks) !== 0,
    hasPrecedingJSDocWithDeprecatedTag: () => (tokenFlags & TokenFlags.PrecedingJSDocWithDeprecated) !== 0,
    hasPrecedingJSDocWithSeeOrLink: () => (tokenFlags & TokenFlags.PrecedingJSDocWithSeeOrLink) !== 0,
    isIdentifier: () => token === SyntaxKind.Identifier || token > SyntaxKind.LastReservedWord,
    isReservedWord: () => token >= SyntaxKind.FirstReservedWord && token <= SyntaxKind.LastReservedWord,
    isUnterminated: () => (tokenFlags & TokenFlags.Unterminated) !== 0,
    getCommentDirectives: () => commentDirectives,
    getNumericLiteralFlags: () => tokenFlags & TokenFlags.NumericLiteralFlags,
    getTokenFlags: () => tokenFlags,
    reScanGreaterToken,
    reScanAsteriskEqualsToken,
    reScanSlashToken,
    reScanTemplateToken,
    reScanTemplateHeadOrNoSubstitutionTemplate,
    scanJsxIdentifier,
    scanJsxAttributeValue,
    reScanJsxAttributeValue,
    reScanJsxToken,
    reScanLessThanToken,
    reScanHashToken,
    reScanQuestionToken,
    reScanInvalidIdentifier,
    scanJsxToken,
    scanJsDocToken,
    scanJSDocCommentTextToken,
    scan,
    getText,
    clearCommentDirectives,
    setText,
    setLanguageVariant,
    resetTokenState,
    setSkipJsDocLeadingAsterisks,
    tryScan,
    lookAhead,
    scanRange
  };
  return scanner;
  function codePointUnchecked(pos2) {
    return codePointAt(text, pos2);
  }
  function codePointChecked(pos2) {
    return pos2 >= 0 && pos2 < end ? codePointUnchecked(pos2) : CharacterCodes.EOF;
  }
  function charCodeUnchecked(pos2) {
    return text.charCodeAt(pos2);
  }
  function charCodeChecked(pos2) {
    return pos2 >= 0 && pos2 < end ? charCodeUnchecked(pos2) : CharacterCodes.EOF;
  }
  function scanNumberFragment() {
    let start2 = pos;
    let allowSeparator = false;
    let result = "";
    while (true) {
      const ch = charCodeUnchecked(pos);
      if (ch === CharacterCodes._) {
        tokenFlags |= TokenFlags.ContainsSeparator;
        if (allowSeparator) {
          allowSeparator = false;
          result += text.substring(start2, pos);
        } else {
          tokenFlags |= TokenFlags.ContainsInvalidSeparator;
        }
        pos++;
        start2 = pos;
        continue;
      }
      if (isDigit(ch)) {
        allowSeparator = true;
        pos++;
        continue;
      }
      break;
    }
    if (charCodeUnchecked(pos - 1) === CharacterCodes._) {
      tokenFlags |= TokenFlags.ContainsInvalidSeparator;
    }
    return result + text.substring(start2, pos);
  }
  function scanNumber() {
    const start2 = pos;
    let mainFragment;
    if (charCodeUnchecked(pos) === CharacterCodes._0) {
      pos++;
      if (charCodeUnchecked(pos) === CharacterCodes._) {
        tokenFlags |= TokenFlags.ContainsSeparator | TokenFlags.ContainsInvalidSeparator;
        pos--;
        mainFragment = scanNumberFragment();
      } else if (!scanDigits()) {
        tokenFlags |= TokenFlags.ContainsLeadingZero;
        mainFragment = "" + +tokenValue;
      } else if (!tokenValue) {
        mainFragment = "0";
      } else {
        tokenValue = "" + parseInt(tokenValue, 8);
        tokenFlags |= TokenFlags.Octal;
        return SyntaxKind.NumericLiteral;
      }
    } else {
      mainFragment = scanNumberFragment();
    }
    let decimalFragment;
    let scientificFragment;
    if (charCodeUnchecked(pos) === CharacterCodes.dot) {
      pos++;
      decimalFragment = scanNumberFragment();
    }
    let end2 = pos;
    if (charCodeUnchecked(pos) === CharacterCodes.E || charCodeUnchecked(pos) === CharacterCodes.e) {
      pos++;
      tokenFlags |= TokenFlags.Scientific;
      if (charCodeUnchecked(pos) === CharacterCodes.plus || charCodeUnchecked(pos) === CharacterCodes.minus)
        pos++;
      const preNumericPart = pos;
      const finalFragment = scanNumberFragment();
      if (finalFragment) {
        scientificFragment = text.substring(end2, preNumericPart) + finalFragment;
        end2 = pos;
      }
    }
    let result;
    if (tokenFlags & TokenFlags.ContainsSeparator) {
      result = mainFragment;
      if (decimalFragment) {
        result += "." + decimalFragment;
      }
      if (scientificFragment) {
        result += scientificFragment;
      }
    } else {
      result = text.substring(start2, end2);
    }
    if (tokenFlags & TokenFlags.ContainsLeadingZero) {
      tokenValue = "" + +result;
      return SyntaxKind.NumericLiteral;
    }
    if (decimalFragment !== void 0 || tokenFlags & TokenFlags.Scientific) {
      checkForIdentifierStartAfterNumericLiteral();
      tokenValue = "" + +result;
      return SyntaxKind.NumericLiteral;
    } else {
      tokenValue = result;
      const type = checkBigIntSuffix();
      checkForIdentifierStartAfterNumericLiteral();
      return type;
    }
  }
  function checkForIdentifierStartAfterNumericLiteral() {
    if (!isIdentifierStart(codePointUnchecked(pos))) {
      return;
    }
    const identifierStart = pos;
    const { length: length2 } = scanIdentifierParts();
    if (!(length2 === 1 && text[identifierStart] === "n")) {
      pos = identifierStart;
    }
  }
  function scanDigits() {
    const start2 = pos;
    let isOctal = true;
    while (isDigit(charCodeChecked(pos))) {
      if (!isOctalDigit(charCodeUnchecked(pos))) {
        isOctal = false;
      }
      pos++;
    }
    tokenValue = text.substring(start2, pos);
    return isOctal;
  }
  function scanExactNumberOfHexDigits(count, canHaveSeparators) {
    const valueString = scanHexDigits(
      count,
      /*scanAsManyAsPossible*/
      false,
      canHaveSeparators
    );
    return valueString ? parseInt(valueString, 16) : -1;
  }
  function scanMinimumNumberOfHexDigits(count, canHaveSeparators) {
    return scanHexDigits(
      count,
      /*scanAsManyAsPossible*/
      true,
      canHaveSeparators
    );
  }
  function scanHexDigits(minCount, scanAsManyAsPossible, canHaveSeparators) {
    let valueChars = [];
    let allowSeparator = false;
    while (valueChars.length < minCount || scanAsManyAsPossible) {
      let ch = charCodeUnchecked(pos);
      if (canHaveSeparators && ch === CharacterCodes._) {
        tokenFlags |= TokenFlags.ContainsSeparator;
        if (allowSeparator) {
          allowSeparator = false;
        }
        pos++;
        continue;
      }
      allowSeparator = canHaveSeparators;
      if (ch >= CharacterCodes.A && ch <= CharacterCodes.F) {
        ch += CharacterCodes.a - CharacterCodes.A;
      } else if (!(ch >= CharacterCodes._0 && ch <= CharacterCodes._9 || ch >= CharacterCodes.a && ch <= CharacterCodes.f)) {
        break;
      }
      valueChars.push(ch);
      pos++;
    }
    if (valueChars.length < minCount) {
      valueChars = [];
    }
    return String.fromCharCode(...valueChars);
  }
  function scanString(jsxAttributeString = false) {
    const quote = charCodeUnchecked(pos);
    pos++;
    let result = "";
    let start2 = pos;
    while (true) {
      if (pos >= end) {
        result += text.substring(start2, pos);
        tokenFlags |= TokenFlags.Unterminated;
        break;
      }
      const ch = charCodeUnchecked(pos);
      if (ch === quote) {
        result += text.substring(start2, pos);
        pos++;
        break;
      }
      if (ch === CharacterCodes.backslash && !jsxAttributeString) {
        result += text.substring(start2, pos);
        result += scanEscapeSequence(EscapeSequenceScanningFlags.String | EscapeSequenceScanningFlags.ReportErrors);
        start2 = pos;
        continue;
      }
      if ((ch === CharacterCodes.lineFeed || ch === CharacterCodes.carriageReturn) && !jsxAttributeString) {
        result += text.substring(start2, pos);
        tokenFlags |= TokenFlags.Unterminated;
        break;
      }
      pos++;
    }
    return result;
  }
  function scanTemplateAndSetTokenValue(shouldEmitInvalidEscapeError) {
    const startedWithBacktick = charCodeUnchecked(pos) === CharacterCodes.backtick;
    pos++;
    let start2 = pos;
    let contents = "";
    let resultingToken;
    while (true) {
      if (pos >= end) {
        contents += text.substring(start2, pos);
        tokenFlags |= TokenFlags.Unterminated;
        resultingToken = startedWithBacktick ? SyntaxKind.NoSubstitutionTemplateLiteral : SyntaxKind.TemplateTail;
        break;
      }
      const currChar = charCodeUnchecked(pos);
      if (currChar === CharacterCodes.backtick) {
        contents += text.substring(start2, pos);
        pos++;
        resultingToken = startedWithBacktick ? SyntaxKind.NoSubstitutionTemplateLiteral : SyntaxKind.TemplateTail;
        break;
      }
      if (currChar === CharacterCodes.$ && pos + 1 < end && charCodeUnchecked(pos + 1) === CharacterCodes.openBrace) {
        contents += text.substring(start2, pos);
        pos += 2;
        resultingToken = startedWithBacktick ? SyntaxKind.TemplateHead : SyntaxKind.TemplateMiddle;
        break;
      }
      if (currChar === CharacterCodes.backslash) {
        contents += text.substring(start2, pos);
        contents += scanEscapeSequence(EscapeSequenceScanningFlags.String | (shouldEmitInvalidEscapeError ? EscapeSequenceScanningFlags.ReportErrors : 0));
        start2 = pos;
        continue;
      }
      if (currChar === CharacterCodes.carriageReturn) {
        contents += text.substring(start2, pos);
        pos++;
        if (pos < end && charCodeUnchecked(pos) === CharacterCodes.lineFeed) {
          pos++;
        }
        contents += "\n";
        start2 = pos;
        continue;
      }
      pos++;
    }
    tokenValue = contents;
    return resultingToken;
  }
  function scanEscapeSequence(flags) {
    const start2 = pos;
    pos++;
    if (pos >= end) {
      return "";
    }
    const ch = charCodeUnchecked(pos);
    pos++;
    switch (ch) {
      case CharacterCodes._0:
        if (pos >= end || !isDigit(charCodeUnchecked(pos))) {
          return "\0";
        }
      // falls through
      case CharacterCodes._1:
      case CharacterCodes._2:
      case CharacterCodes._3:
        if (pos < end && isOctalDigit(charCodeUnchecked(pos))) {
          pos++;
        }
      // falls through
      case CharacterCodes._4:
      case CharacterCodes._5:
      case CharacterCodes._6:
      case CharacterCodes._7:
        if (pos < end && isOctalDigit(charCodeUnchecked(pos))) {
          pos++;
        }
        tokenFlags |= TokenFlags.ContainsInvalidEscape;
        if (flags & EscapeSequenceScanningFlags.ReportInvalidEscapeErrors) {
          const code = parseInt(text.substring(start2 + 1, pos), 8);
          return String.fromCharCode(code);
        }
        return text.substring(start2, pos);
      case CharacterCodes._8:
      case CharacterCodes._9:
        tokenFlags |= TokenFlags.ContainsInvalidEscape;
        if (flags & EscapeSequenceScanningFlags.ReportInvalidEscapeErrors) {
          return String.fromCharCode(ch);
        }
        return text.substring(start2, pos);
      case CharacterCodes.b:
        return "\b";
      case CharacterCodes.t:
        return "	";
      case CharacterCodes.n:
        return "\n";
      case CharacterCodes.v:
        return "\v";
      case CharacterCodes.f:
        return "\f";
      case CharacterCodes.r:
        return "\r";
      case CharacterCodes.singleQuote:
        return "'";
      case CharacterCodes.doubleQuote:
        return '"';
      case CharacterCodes.u:
        if (pos < end && charCodeUnchecked(pos) === CharacterCodes.openBrace) {
          pos -= 2;
          const result = scanExtendedUnicodeEscape();
          if (!(flags & EscapeSequenceScanningFlags.AllowExtendedUnicodeEscape)) {
            tokenFlags |= TokenFlags.ContainsInvalidEscape;
          }
          return result;
        }
        for (; pos < start2 + 6; pos++) {
          if (!(pos < end && isHexDigit(charCodeUnchecked(pos)))) {
            tokenFlags |= TokenFlags.ContainsInvalidEscape;
            return text.substring(start2, pos);
          }
        }
        tokenFlags |= TokenFlags.UnicodeEscape;
        {
          const escapedValue = parseInt(text.substring(start2 + 2, pos), 16);
          const escapedValueString = String.fromCharCode(escapedValue);
          if (flags & EscapeSequenceScanningFlags.AnyUnicodeMode && escapedValue >= 55296 && escapedValue <= 56319 && pos + 6 < end && text.substring(pos, pos + 2) === "\\u" && charCodeUnchecked(pos + 2) !== CharacterCodes.openBrace) {
            const nextStart = pos;
            let nextPos = pos + 2;
            for (; nextPos < nextStart + 6; nextPos++) {
              if (!isHexDigit(charCodeUnchecked(nextPos))) {
                return escapedValueString;
              }
            }
            const nextEscapedValue = parseInt(text.substring(nextStart + 2, nextPos), 16);
            if (nextEscapedValue >= 56320 && nextEscapedValue <= 57343) {
              pos = nextPos;
              return escapedValueString + String.fromCharCode(nextEscapedValue);
            }
          }
          return escapedValueString;
        }
      case CharacterCodes.x:
        for (; pos < start2 + 4; pos++) {
          if (!(pos < end && isHexDigit(charCodeUnchecked(pos)))) {
            tokenFlags |= TokenFlags.ContainsInvalidEscape;
            return text.substring(start2, pos);
          }
        }
        tokenFlags |= TokenFlags.HexEscape;
        return String.fromCharCode(parseInt(text.substring(start2 + 2, pos), 16));
      case CharacterCodes.carriageReturn:
        if (pos < end && charCodeUnchecked(pos) === CharacterCodes.lineFeed) {
          pos++;
        }
      // falls through
      case CharacterCodes.lineFeed:
      case CharacterCodes.lineSeparator:
      case CharacterCodes.paragraphSeparator:
        return "";
      default:
        return String.fromCharCode(ch);
    }
  }
  function scanExtendedUnicodeEscape() {
    const start2 = pos;
    pos += 3;
    const escapedValueString = scanMinimumNumberOfHexDigits(
      1,
      /*canHaveSeparators*/
      false
    );
    const escapedValue = escapedValueString ? parseInt(escapedValueString, 16) : -1;
    let isInvalidExtendedEscape = false;
    if (escapedValue < 0) {
      isInvalidExtendedEscape = true;
    } else if (escapedValue > 1114111) {
      isInvalidExtendedEscape = true;
    }
    if (pos >= end) {
      isInvalidExtendedEscape = true;
    } else if (charCodeUnchecked(pos) === CharacterCodes.closeBrace) {
      pos++;
    } else {
      isInvalidExtendedEscape = true;
    }
    if (isInvalidExtendedEscape) {
      tokenFlags |= TokenFlags.ContainsInvalidEscape;
      return text.substring(start2, pos);
    }
    tokenFlags |= TokenFlags.ExtendedUnicodeEscape;
    return utf16EncodeAsString(escapedValue);
  }
  function peekUnicodeEscape() {
    if (pos + 5 < end && charCodeUnchecked(pos + 1) === CharacterCodes.u) {
      const start2 = pos;
      pos += 2;
      const value = scanExactNumberOfHexDigits(
        4,
        /*canHaveSeparators*/
        false
      );
      pos = start2;
      return value;
    }
    return -1;
  }
  function peekExtendedUnicodeEscape() {
    if (codePointUnchecked(pos + 1) === CharacterCodes.u && codePointUnchecked(pos + 2) === CharacterCodes.openBrace) {
      const start2 = pos;
      pos += 3;
      const escapedValueString = scanMinimumNumberOfHexDigits(
        1,
        /*canHaveSeparators*/
        false
      );
      const escapedValue = escapedValueString ? parseInt(escapedValueString, 16) : -1;
      pos = start2;
      return escapedValue;
    }
    return -1;
  }
  function scanIdentifierParts() {
    let result = "";
    let start2 = pos;
    while (pos < end) {
      let ch = codePointUnchecked(pos);
      if (isIdentifierPart(ch)) {
        pos += charSize(ch);
      } else if (ch === CharacterCodes.backslash) {
        ch = peekExtendedUnicodeEscape();
        if (ch >= 0 && isIdentifierPart(ch)) {
          result += scanExtendedUnicodeEscape();
          start2 = pos;
          continue;
        }
        ch = peekUnicodeEscape();
        if (!(ch >= 0 && isIdentifierPart(ch))) {
          break;
        }
        tokenFlags |= TokenFlags.UnicodeEscape;
        result += text.substring(start2, pos);
        result += utf16EncodeAsString(ch);
        pos += 6;
        start2 = pos;
      } else {
        break;
      }
    }
    result += text.substring(start2, pos);
    return result;
  }
  function getIdentifierToken() {
    const len = tokenValue.length;
    if (len >= 2 && len <= 12) {
      const ch = tokenValue.charCodeAt(0);
      if (ch >= CharacterCodes.a && ch <= CharacterCodes.z) {
        const keyword = textToKeyword.get(tokenValue);
        if (keyword !== void 0) {
          return token = keyword;
        }
      }
    }
    return token = SyntaxKind.Identifier;
  }
  function scanBinaryOrOctalDigits(base) {
    let value = "";
    let separatorAllowed = false;
    while (true) {
      const ch = charCodeUnchecked(pos);
      if (ch === CharacterCodes._) {
        tokenFlags |= TokenFlags.ContainsSeparator;
        if (separatorAllowed) {
          separatorAllowed = false;
        }
        pos++;
        continue;
      }
      separatorAllowed = true;
      if (!isDigit(ch) || ch - CharacterCodes._0 >= base) {
        break;
      }
      value += text[pos];
      pos++;
    }
    return value;
  }
  function checkBigIntSuffix() {
    if (charCodeUnchecked(pos) === CharacterCodes.n) {
      tokenValue += "n";
      if (tokenFlags & TokenFlags.BinaryOrOctalSpecifier) {
        tokenValue = parsePseudoBigInt(tokenValue) + "n";
      }
      pos++;
      return SyntaxKind.BigIntLiteral;
    } else {
      const numericValue = tokenFlags & TokenFlags.BinarySpecifier ? parseInt(tokenValue.slice(2), 2) : tokenFlags & TokenFlags.OctalSpecifier ? parseInt(tokenValue.slice(2), 8) : +tokenValue;
      tokenValue = "" + numericValue;
      return SyntaxKind.NumericLiteral;
    }
  }
  function scan() {
    fullStartPos = pos;
    tokenFlags = TokenFlags.None;
    while (true) {
      tokenStart = pos;
      if (pos >= end) {
        return token = SyntaxKind.EndOfFile;
      }
      const ch = codePointUnchecked(pos);
      if (pos === 0) {
        if (ch === CharacterCodes.hash && isShebangTrivia(text, pos)) {
          pos = scanShebangTrivia(text, pos);
          if (skipTrivia2) {
            continue;
          } else {
            return token = SyntaxKind.Unknown;
          }
        }
      }
      switch (ch) {
        case CharacterCodes.lineFeed:
        case CharacterCodes.carriageReturn:
          tokenFlags |= TokenFlags.PrecedingLineBreak;
          if (skipTrivia2) {
            pos++;
            continue;
          } else {
            if (ch === CharacterCodes.carriageReturn && pos + 1 < end && charCodeUnchecked(pos + 1) === CharacterCodes.lineFeed) {
              pos += 2;
            } else {
              pos++;
            }
            return token = SyntaxKind.NewLineTrivia;
          }
        case CharacterCodes.tab:
        case CharacterCodes.verticalTab:
        case CharacterCodes.formFeed:
        case CharacterCodes.space:
        case CharacterCodes.nonBreakingSpace:
        case CharacterCodes.ogham:
        case CharacterCodes.enQuad:
        case CharacterCodes.emQuad:
        case CharacterCodes.enSpace:
        case CharacterCodes.emSpace:
        case CharacterCodes.threePerEmSpace:
        case CharacterCodes.fourPerEmSpace:
        case CharacterCodes.sixPerEmSpace:
        case CharacterCodes.figureSpace:
        case CharacterCodes.punctuationSpace:
        case CharacterCodes.thinSpace:
        case CharacterCodes.hairSpace:
        case CharacterCodes.zeroWidthSpace:
        case CharacterCodes.narrowNoBreakSpace:
        case CharacterCodes.mathematicalSpace:
        case CharacterCodes.ideographicSpace:
        case CharacterCodes.byteOrderMark:
          if (skipTrivia2) {
            pos++;
            continue;
          } else {
            while (pos < end && isWhiteSpaceSingleLine(charCodeUnchecked(pos))) {
              pos++;
            }
            return token = SyntaxKind.WhitespaceTrivia;
          }
        case CharacterCodes.exclamation:
          if (charCodeUnchecked(pos + 1) === CharacterCodes.equals) {
            if (charCodeUnchecked(pos + 2) === CharacterCodes.equals) {
              return pos += 3, token = SyntaxKind.ExclamationEqualsEqualsToken;
            }
            return pos += 2, token = SyntaxKind.ExclamationEqualsToken;
          }
          pos++;
          return token = SyntaxKind.ExclamationToken;
        case CharacterCodes.doubleQuote:
        case CharacterCodes.singleQuote:
          tokenValue = scanString();
          return token = SyntaxKind.StringLiteral;
        case CharacterCodes.backtick:
          return token = scanTemplateAndSetTokenValue(
            /*shouldEmitInvalidEscapeError*/
            false
          );
        case CharacterCodes.percent:
          if (charCodeUnchecked(pos + 1) === CharacterCodes.equals) {
            return pos += 2, token = SyntaxKind.PercentEqualsToken;
          }
          pos++;
          return token = SyntaxKind.PercentToken;
        case CharacterCodes.ampersand:
          if (charCodeUnchecked(pos + 1) === CharacterCodes.ampersand) {
            if (charCodeUnchecked(pos + 2) === CharacterCodes.equals) {
              return pos += 3, token = SyntaxKind.AmpersandAmpersandEqualsToken;
            }
            return pos += 2, token = SyntaxKind.AmpersandAmpersandToken;
          }
          if (charCodeUnchecked(pos + 1) === CharacterCodes.equals) {
            return pos += 2, token = SyntaxKind.AmpersandEqualsToken;
          }
          pos++;
          return token = SyntaxKind.AmpersandToken;
        case CharacterCodes.openParen:
          pos++;
          return token = SyntaxKind.OpenParenToken;
        case CharacterCodes.closeParen:
          pos++;
          return token = SyntaxKind.CloseParenToken;
        case CharacterCodes.asterisk:
          if (charCodeUnchecked(pos + 1) === CharacterCodes.equals) {
            return pos += 2, token = SyntaxKind.AsteriskEqualsToken;
          }
          if (charCodeUnchecked(pos + 1) === CharacterCodes.asterisk) {
            if (charCodeUnchecked(pos + 2) === CharacterCodes.equals) {
              return pos += 3, token = SyntaxKind.AsteriskAsteriskEqualsToken;
            }
            return pos += 2, token = SyntaxKind.AsteriskAsteriskToken;
          }
          pos++;
          if (skipJsDocLeadingAsterisks && (tokenFlags & TokenFlags.PrecedingJSDocLeadingAsterisks) === 0 && tokenFlags & TokenFlags.PrecedingLineBreak) {
            tokenFlags |= TokenFlags.PrecedingJSDocLeadingAsterisks;
            continue;
          }
          return token = SyntaxKind.AsteriskToken;
        case CharacterCodes.plus:
          if (charCodeUnchecked(pos + 1) === CharacterCodes.plus) {
            return pos += 2, token = SyntaxKind.PlusPlusToken;
          }
          if (charCodeUnchecked(pos + 1) === CharacterCodes.equals) {
            return pos += 2, token = SyntaxKind.PlusEqualsToken;
          }
          pos++;
          return token = SyntaxKind.PlusToken;
        case CharacterCodes.comma:
          pos++;
          return token = SyntaxKind.CommaToken;
        case CharacterCodes.minus:
          if (charCodeUnchecked(pos + 1) === CharacterCodes.minus) {
            return pos += 2, token = SyntaxKind.MinusMinusToken;
          }
          if (charCodeUnchecked(pos + 1) === CharacterCodes.equals) {
            return pos += 2, token = SyntaxKind.MinusEqualsToken;
          }
          pos++;
          return token = SyntaxKind.MinusToken;
        case CharacterCodes.dot:
          if (isDigit(charCodeUnchecked(pos + 1))) {
            scanNumber();
            return token = SyntaxKind.NumericLiteral;
          }
          if (charCodeUnchecked(pos + 1) === CharacterCodes.dot && charCodeUnchecked(pos + 2) === CharacterCodes.dot) {
            return pos += 3, token = SyntaxKind.DotDotDotToken;
          }
          pos++;
          return token = SyntaxKind.DotToken;
        case CharacterCodes.slash:
          if (charCodeUnchecked(pos + 1) === CharacterCodes.slash) {
            pos += 2;
            while (pos < end) {
              if (isLineBreak(charCodeUnchecked(pos))) {
                break;
              }
              pos++;
            }
            commentDirectives = appendIfCommentDirective(commentDirectives, text.slice(tokenStart, pos), commentDirectiveRegExSingleLine, tokenStart);
            if (skipTrivia2) {
              continue;
            } else {
              return token = SyntaxKind.SingleLineCommentTrivia;
            }
          }
          if (charCodeUnchecked(pos + 1) === CharacterCodes.asterisk) {
            pos += 2;
            const isJSDoc2 = charCodeUnchecked(pos) === CharacterCodes.asterisk && charCodeUnchecked(pos + 1) !== CharacterCodes.slash;
            let commentClosed = false;
            let lastLineStart = tokenStart;
            while (pos < end) {
              const ch2 = charCodeUnchecked(pos);
              if (ch2 === CharacterCodes.asterisk && charCodeUnchecked(pos + 1) === CharacterCodes.slash) {
                pos += 2;
                commentClosed = true;
                break;
              }
              pos++;
              if (isLineBreak(ch2)) {
                lastLineStart = pos;
                tokenFlags |= TokenFlags.PrecedingLineBreak;
              }
            }
            if (isJSDoc2) {
              tokenFlags |= TokenFlags.PrecedingJSDocComment;
              tokenFlags = scanJSDocCommentForTags(text.slice(tokenStart, pos), tokenFlags);
            }
            commentDirectives = appendIfCommentDirective(commentDirectives, text.slice(lastLineStart, pos), commentDirectiveRegExMultiLine, lastLineStart);
            if (skipTrivia2) {
              continue;
            } else {
              if (!commentClosed) {
                tokenFlags |= TokenFlags.Unterminated;
              }
              return token = SyntaxKind.MultiLineCommentTrivia;
            }
          }
          if (charCodeUnchecked(pos + 1) === CharacterCodes.equals) {
            return pos += 2, token = SyntaxKind.SlashEqualsToken;
          }
          pos++;
          return token = SyntaxKind.SlashToken;
        case CharacterCodes._0:
          if (pos + 2 < end && (charCodeUnchecked(pos + 1) === CharacterCodes.X || charCodeUnchecked(pos + 1) === CharacterCodes.x)) {
            pos += 2;
            tokenValue = scanMinimumNumberOfHexDigits(
              1,
              /*canHaveSeparators*/
              true
            );
            if (!tokenValue) {
              tokenValue = "0";
            }
            tokenValue = "0x" + tokenValue;
            tokenFlags |= TokenFlags.HexSpecifier;
            return token = checkBigIntSuffix();
          } else if (pos + 2 < end && (charCodeUnchecked(pos + 1) === CharacterCodes.B || charCodeUnchecked(pos + 1) === CharacterCodes.b)) {
            pos += 2;
            tokenValue = scanBinaryOrOctalDigits(2);
            if (!tokenValue) {
              tokenValue = "0";
            }
            tokenValue = "0b" + tokenValue;
            tokenFlags |= TokenFlags.BinarySpecifier;
            return token = checkBigIntSuffix();
          } else if (pos + 2 < end && (charCodeUnchecked(pos + 1) === CharacterCodes.O || charCodeUnchecked(pos + 1) === CharacterCodes.o)) {
            pos += 2;
            tokenValue = scanBinaryOrOctalDigits(8);
            if (!tokenValue) {
              tokenValue = "0";
            }
            tokenValue = "0o" + tokenValue;
            tokenFlags |= TokenFlags.OctalSpecifier;
            return token = checkBigIntSuffix();
          }
        // falls through
        case CharacterCodes._1:
        case CharacterCodes._2:
        case CharacterCodes._3:
        case CharacterCodes._4:
        case CharacterCodes._5:
        case CharacterCodes._6:
        case CharacterCodes._7:
        case CharacterCodes._8:
        case CharacterCodes._9:
          return token = scanNumber();
        case CharacterCodes.colon:
          pos++;
          return token = SyntaxKind.ColonToken;
        case CharacterCodes.semicolon:
          pos++;
          return token = SyntaxKind.SemicolonToken;
        case CharacterCodes.lessThan:
          if (isConflictMarkerTrivia(text, pos)) {
            pos = scanConflictMarkerTrivia(text, pos);
            if (skipTrivia2) {
              continue;
            } else {
              return token = SyntaxKind.ConflictMarkerTrivia;
            }
          }
          if (charCodeUnchecked(pos + 1) === CharacterCodes.lessThan) {
            if (charCodeUnchecked(pos + 2) === CharacterCodes.equals) {
              return pos += 3, token = SyntaxKind.LessThanLessThanEqualsToken;
            }
            return pos += 2, token = SyntaxKind.LessThanLessThanToken;
          }
          if (charCodeUnchecked(pos + 1) === CharacterCodes.equals) {
            return pos += 2, token = SyntaxKind.LessThanEqualsToken;
          }
          if (languageVariant === LanguageVariant.JSX && charCodeUnchecked(pos + 1) === CharacterCodes.slash && charCodeUnchecked(pos + 2) !== CharacterCodes.asterisk) {
            return pos += 2, token = SyntaxKind.LessThanSlashToken;
          }
          pos++;
          return token = SyntaxKind.LessThanToken;
        case CharacterCodes.equals:
          if (isConflictMarkerTrivia(text, pos)) {
            pos = scanConflictMarkerTrivia(text, pos);
            if (skipTrivia2) {
              continue;
            } else {
              return token = SyntaxKind.ConflictMarkerTrivia;
            }
          }
          if (charCodeUnchecked(pos + 1) === CharacterCodes.equals) {
            if (charCodeUnchecked(pos + 2) === CharacterCodes.equals) {
              return pos += 3, token = SyntaxKind.EqualsEqualsEqualsToken;
            }
            return pos += 2, token = SyntaxKind.EqualsEqualsToken;
          }
          if (charCodeUnchecked(pos + 1) === CharacterCodes.greaterThan) {
            return pos += 2, token = SyntaxKind.EqualsGreaterThanToken;
          }
          pos++;
          return token = SyntaxKind.EqualsToken;
        case CharacterCodes.greaterThan:
          if (isConflictMarkerTrivia(text, pos)) {
            pos = scanConflictMarkerTrivia(text, pos);
            if (skipTrivia2) {
              continue;
            } else {
              return token = SyntaxKind.ConflictMarkerTrivia;
            }
          }
          pos++;
          return token = SyntaxKind.GreaterThanToken;
        case CharacterCodes.question:
          if (charCodeUnchecked(pos + 1) === CharacterCodes.dot && !isDigit(charCodeUnchecked(pos + 2))) {
            return pos += 2, token = SyntaxKind.QuestionDotToken;
          }
          if (charCodeUnchecked(pos + 1) === CharacterCodes.question) {
            if (charCodeUnchecked(pos + 2) === CharacterCodes.equals) {
              return pos += 3, token = SyntaxKind.QuestionQuestionEqualsToken;
            }
            return pos += 2, token = SyntaxKind.QuestionQuestionToken;
          }
          pos++;
          return token = SyntaxKind.QuestionToken;
        case CharacterCodes.openBracket:
          pos++;
          return token = SyntaxKind.OpenBracketToken;
        case CharacterCodes.closeBracket:
          pos++;
          return token = SyntaxKind.CloseBracketToken;
        case CharacterCodes.caret:
          if (charCodeUnchecked(pos + 1) === CharacterCodes.equals) {
            return pos += 2, token = SyntaxKind.CaretEqualsToken;
          }
          pos++;
          return token = SyntaxKind.CaretToken;
        case CharacterCodes.openBrace:
          pos++;
          return token = SyntaxKind.OpenBraceToken;
        case CharacterCodes.bar:
          if (isConflictMarkerTrivia(text, pos)) {
            pos = scanConflictMarkerTrivia(text, pos);
            if (skipTrivia2) {
              continue;
            } else {
              return token = SyntaxKind.ConflictMarkerTrivia;
            }
          }
          if (charCodeUnchecked(pos + 1) === CharacterCodes.bar) {
            if (charCodeUnchecked(pos + 2) === CharacterCodes.equals) {
              return pos += 3, token = SyntaxKind.BarBarEqualsToken;
            }
            return pos += 2, token = SyntaxKind.BarBarToken;
          }
          if (charCodeUnchecked(pos + 1) === CharacterCodes.equals) {
            return pos += 2, token = SyntaxKind.BarEqualsToken;
          }
          pos++;
          return token = SyntaxKind.BarToken;
        case CharacterCodes.closeBrace:
          pos++;
          return token = SyntaxKind.CloseBraceToken;
        case CharacterCodes.tilde:
          pos++;
          return token = SyntaxKind.TildeToken;
        case CharacterCodes.at:
          pos++;
          return token = SyntaxKind.AtToken;
        case CharacterCodes.backslash: {
          const extendedCookedChar = peekExtendedUnicodeEscape();
          if (extendedCookedChar >= 0 && isIdentifierStart(extendedCookedChar)) {
            tokenValue = scanExtendedUnicodeEscape() + scanIdentifierParts();
            return token = getIdentifierToken();
          }
          const cookedChar = peekUnicodeEscape();
          if (cookedChar >= 0 && isIdentifierStart(cookedChar)) {
            pos += 6;
            tokenFlags |= TokenFlags.UnicodeEscape;
            tokenValue = String.fromCharCode(cookedChar) + scanIdentifierParts();
            return token = getIdentifierToken();
          }
          pos++;
          return token = SyntaxKind.Unknown;
        }
        case CharacterCodes.hash:
          if (pos !== 0 && text[pos + 1] === "!") {
            pos++;
            return token = SyntaxKind.Unknown;
          }
          {
            const charAfterHash = codePointUnchecked(pos + 1);
            if (charAfterHash === CharacterCodes.backslash) {
              pos++;
              const extendedCookedChar = peekExtendedUnicodeEscape();
              if (extendedCookedChar >= 0 && isIdentifierStart(extendedCookedChar)) {
                tokenValue = "#" + scanExtendedUnicodeEscape() + scanIdentifierParts();
                return token = SyntaxKind.PrivateIdentifier;
              }
              const cookedChar = peekUnicodeEscape();
              if (cookedChar >= 0 && isIdentifierStart(cookedChar)) {
                pos += 6;
                tokenFlags |= TokenFlags.UnicodeEscape;
                tokenValue = "#" + String.fromCharCode(cookedChar) + scanIdentifierParts();
                return token = SyntaxKind.PrivateIdentifier;
              }
              pos--;
            }
            if (isIdentifierStart(charAfterHash)) {
              pos++;
              scanIdentifier(charAfterHash);
            } else {
              tokenValue = "#";
            }
            return token = SyntaxKind.PrivateIdentifier;
          }
        case CharacterCodes.replacementCharacter:
          pos = end;
          return token = SyntaxKind.NonTextFileMarkerTrivia;
        default: {
          const identifierKind = scanIdentifier(ch);
          if (identifierKind) {
            return token = identifierKind;
          } else if (isWhiteSpaceSingleLine(ch)) {
            pos += charSize(ch);
            continue;
          } else if (isLineBreak(ch)) {
            tokenFlags |= TokenFlags.PrecedingLineBreak;
            pos += charSize(ch);
            continue;
          }
          const size = charSize(ch);
          pos += size;
          return token = SyntaxKind.Unknown;
        }
      }
    }
  }
  function reScanInvalidIdentifier() {
    pos = tokenStart = fullStartPos;
    tokenFlags = 0;
    const ch = codePointUnchecked(pos);
    const identifierKind = scanIdentifier(ch);
    if (identifierKind) {
      return token = identifierKind;
    }
    pos += charSize(ch);
    return token;
  }
  function scanIdentifier(startCharacter) {
    let ch = startCharacter;
    if (isIdentifierStart(ch)) {
      pos += charSize(ch);
      while (pos < end && isIdentifierPart(ch = codePointUnchecked(pos)))
        pos += charSize(ch);
      tokenValue = text.substring(tokenStart, pos);
      if (ch === CharacterCodes.backslash) {
        tokenValue += scanIdentifierParts();
      }
      return getIdentifierToken();
    }
  }
  function reScanGreaterToken() {
    if (token === SyntaxKind.GreaterThanToken) {
      if (charCodeUnchecked(pos) === CharacterCodes.greaterThan) {
        if (charCodeUnchecked(pos + 1) === CharacterCodes.greaterThan) {
          if (charCodeUnchecked(pos + 2) === CharacterCodes.equals) {
            return pos += 3, token = SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken;
          }
          return pos += 2, token = SyntaxKind.GreaterThanGreaterThanGreaterThanToken;
        }
        if (charCodeUnchecked(pos + 1) === CharacterCodes.equals) {
          return pos += 2, token = SyntaxKind.GreaterThanGreaterThanEqualsToken;
        }
        pos++;
        return token = SyntaxKind.GreaterThanGreaterThanToken;
      }
      if (charCodeUnchecked(pos) === CharacterCodes.equals) {
        pos++;
        return token = SyntaxKind.GreaterThanEqualsToken;
      }
    }
    return token;
  }
  function reScanAsteriskEqualsToken() {
    pos = tokenStart + 1;
    return token = SyntaxKind.EqualsToken;
  }
  function reScanSlashToken() {
    if (token === SyntaxKind.SlashToken || token === SyntaxKind.SlashEqualsToken) {
      const startOfRegExpBody = tokenStart + 1;
      pos = startOfRegExpBody;
      let inEscape = false;
      let inCharacterClass = false;
      while (true) {
        const ch = charCodeChecked(pos);
        if (ch === CharacterCodes.EOF || isLineBreak(ch)) {
          tokenFlags |= TokenFlags.Unterminated;
          break;
        }
        if (inEscape) {
          inEscape = false;
        } else if (ch === CharacterCodes.slash && !inCharacterClass) {
          break;
        } else if (ch === CharacterCodes.openBracket) {
          inCharacterClass = true;
        } else if (ch === CharacterCodes.backslash) {
          inEscape = true;
        } else if (ch === CharacterCodes.closeBracket) {
          inCharacterClass = false;
        }
        pos++;
      }
      if (tokenFlags & TokenFlags.Unterminated) {
        pos = startOfRegExpBody;
        inEscape = false;
        let characterClassDepth = 0;
        let inDecimalQuantifier = false;
        let groupDepth = 0;
        while (pos < end && !isLineBreak(charCodeUnchecked(pos))) {
          const ch = charCodeUnchecked(pos);
          if (inEscape) {
            inEscape = false;
          } else if (ch === CharacterCodes.backslash) {
            inEscape = true;
          } else if (ch === CharacterCodes.openBracket) {
            characterClassDepth++;
          } else if (ch === CharacterCodes.closeBracket && characterClassDepth) {
            characterClassDepth--;
          } else if (!characterClassDepth) {
            if (ch === CharacterCodes.openBrace) {
              inDecimalQuantifier = true;
            } else if (ch === CharacterCodes.closeBrace && inDecimalQuantifier) {
              inDecimalQuantifier = false;
            } else if (!inDecimalQuantifier) {
              if (ch === CharacterCodes.openParen) {
                groupDepth++;
              } else if (ch === CharacterCodes.closeParen && groupDepth) {
                groupDepth--;
              } else if (ch === CharacterCodes.closeParen || ch === CharacterCodes.closeBracket || ch === CharacterCodes.closeBrace) {
                break;
              }
            }
          }
          pos++;
        }
        while (isWhiteSpaceLike(charCodeChecked(pos - 1)) || charCodeChecked(pos - 1) === CharacterCodes.semicolon)
          pos--;
      } else {
        pos++;
        while (true) {
          const ch = codePointChecked(pos);
          if (ch === CharacterCodes.EOF || !isIdentifierPart(ch)) {
            break;
          }
          const size = charSize(ch);
          pos += size;
        }
      }
      tokenValue = text.substring(tokenStart, pos);
      token = SyntaxKind.RegularExpressionLiteral;
    }
    return token;
  }
  function appendIfCommentDirective(commentDirectives2, text2, commentDirectiveRegEx, lineStart) {
    const type = getDirectiveFromComment(text2.trimStart(), commentDirectiveRegEx);
    if (type === void 0) {
      return commentDirectives2;
    }
    if (!commentDirectives2) {
      commentDirectives2 = [];
    }
    commentDirectives2.push({
      range: { pos: lineStart, end: pos },
      type
    });
    return commentDirectives2;
  }
  function getDirectiveFromComment(text2, commentDirectiveRegEx) {
    const match = commentDirectiveRegEx.exec(text2);
    if (!match) {
      return void 0;
    }
    switch (match[1]) {
      case "ts-expect-error":
        return CommentDirectiveType.ExpectError;
      case "ts-ignore":
        return CommentDirectiveType.Ignore;
    }
    return void 0;
  }
  function reScanTemplateToken(isTaggedTemplate) {
    pos = tokenStart;
    return token = scanTemplateAndSetTokenValue(!isTaggedTemplate);
  }
  function reScanTemplateHeadOrNoSubstitutionTemplate() {
    pos = tokenStart;
    return token = scanTemplateAndSetTokenValue(
      /*shouldEmitInvalidEscapeError*/
      true
    );
  }
  function reScanJsxToken(allowMultilineJsxText = true) {
    pos = tokenStart = fullStartPos;
    return token = scanJsxToken(allowMultilineJsxText);
  }
  function reScanLessThanToken() {
    if (token === SyntaxKind.LessThanLessThanToken) {
      pos = tokenStart + 1;
      return token = SyntaxKind.LessThanToken;
    }
    return token;
  }
  function reScanHashToken() {
    if (token === SyntaxKind.PrivateIdentifier) {
      pos = tokenStart + 1;
      return token = SyntaxKind.HashToken;
    }
    return token;
  }
  function reScanQuestionToken() {
    pos = tokenStart + 1;
    return token = SyntaxKind.QuestionToken;
  }
  function scanJsxToken(allowMultilineJsxText = true) {
    fullStartPos = tokenStart = pos;
    if (pos >= end) {
      return token = SyntaxKind.EndOfFile;
    }
    let char = charCodeUnchecked(pos);
    if (char === CharacterCodes.lessThan) {
      if (charCodeUnchecked(pos + 1) === CharacterCodes.slash) {
        pos += 2;
        return token = SyntaxKind.LessThanSlashToken;
      }
      pos++;
      return token = SyntaxKind.LessThanToken;
    }
    if (char === CharacterCodes.openBrace) {
      pos++;
      return token = SyntaxKind.OpenBraceToken;
    }
    let firstNonWhitespace = 0;
    while (pos < end) {
      char = charCodeUnchecked(pos);
      if (char === CharacterCodes.openBrace) {
        break;
      }
      if (char === CharacterCodes.lessThan) {
        if (isConflictMarkerTrivia(text, pos)) {
          pos = scanConflictMarkerTrivia(text, pos);
          return token = SyntaxKind.ConflictMarkerTrivia;
        }
        break;
      }
      if (isLineBreak(char) && firstNonWhitespace === 0) {
        firstNonWhitespace = -1;
      } else if (!allowMultilineJsxText && isLineBreak(char) && firstNonWhitespace > 0) {
        break;
      } else if (!isWhiteSpaceLike(char)) {
        firstNonWhitespace = pos;
      }
      pos++;
    }
    tokenValue = text.substring(fullStartPos, pos);
    return firstNonWhitespace === -1 ? SyntaxKind.JsxTextAllWhiteSpaces : SyntaxKind.JsxText;
  }
  function scanJsxIdentifier() {
    if (tokenIsIdentifierOrKeyword(token)) {
      while (pos < end) {
        const ch = charCodeUnchecked(pos);
        if (ch === CharacterCodes.minus) {
          tokenValue += "-";
          pos++;
          continue;
        }
        const oldPos = pos;
        tokenValue += scanIdentifierParts();
        if (pos === oldPos) {
          break;
        }
      }
      return getIdentifierToken();
    }
    return token;
  }
  function scanJsxAttributeValue() {
    fullStartPos = pos;
    switch (charCodeUnchecked(pos)) {
      case CharacterCodes.doubleQuote:
      case CharacterCodes.singleQuote:
        tokenValue = scanString(
          /*jsxAttributeString*/
          true
        );
        return token = SyntaxKind.StringLiteral;
      default:
        return scan();
    }
  }
  function reScanJsxAttributeValue() {
    pos = tokenStart = fullStartPos;
    return scanJsxAttributeValue();
  }
  function scanJSDocCommentTextToken(inBackticks) {
    fullStartPos = tokenStart = pos;
    tokenFlags = TokenFlags.None;
    if (pos >= end) {
      return token = SyntaxKind.EndOfFile;
    }
    for (let ch = charCodeUnchecked(pos); pos < end && (!isLineBreak(ch) && ch !== CharacterCodes.backtick); ch = codePointUnchecked(++pos)) {
      if (!inBackticks) {
        if (ch === CharacterCodes.openBrace) {
          break;
        } else if (ch === CharacterCodes.at && pos - 1 >= 0 && isWhiteSpaceSingleLine(charCodeUnchecked(pos - 1)) && pos + 1 < end && isIdentifierStart(charCodeUnchecked(pos + 1))) {
          break;
        }
      }
    }
    if (pos === tokenStart) {
      return scanJsDocToken();
    }
    tokenValue = text.substring(tokenStart, pos);
    return token = SyntaxKind.JSDocCommentTextToken;
  }
  function scanJsDocToken() {
    fullStartPos = tokenStart = pos;
    tokenFlags = TokenFlags.None;
    if (pos >= end) {
      return token = SyntaxKind.EndOfFile;
    }
    const ch = codePointUnchecked(pos);
    pos += charSize(ch);
    switch (ch) {
      case CharacterCodes.tab:
      case CharacterCodes.verticalTab:
      case CharacterCodes.formFeed:
      case CharacterCodes.space:
        while (pos < end && isWhiteSpaceSingleLine(charCodeUnchecked(pos))) {
          pos++;
        }
        return token = SyntaxKind.WhitespaceTrivia;
      case CharacterCodes.at:
        return token = SyntaxKind.AtToken;
      case CharacterCodes.carriageReturn:
        if (charCodeUnchecked(pos) === CharacterCodes.lineFeed) {
          pos++;
        }
      // falls through
      case CharacterCodes.lineFeed:
        tokenFlags |= TokenFlags.PrecedingLineBreak;
        return token = SyntaxKind.NewLineTrivia;
      case CharacterCodes.asterisk:
        return token = SyntaxKind.AsteriskToken;
      case CharacterCodes.openBrace:
        return token = SyntaxKind.OpenBraceToken;
      case CharacterCodes.closeBrace:
        return token = SyntaxKind.CloseBraceToken;
      case CharacterCodes.openBracket:
        return token = SyntaxKind.OpenBracketToken;
      case CharacterCodes.closeBracket:
        return token = SyntaxKind.CloseBracketToken;
      case CharacterCodes.openParen:
        return token = SyntaxKind.OpenParenToken;
      case CharacterCodes.closeParen:
        return token = SyntaxKind.CloseParenToken;
      case CharacterCodes.lessThan:
        return token = SyntaxKind.LessThanToken;
      case CharacterCodes.greaterThan:
        return token = SyntaxKind.GreaterThanToken;
      case CharacterCodes.equals:
        return token = SyntaxKind.EqualsToken;
      case CharacterCodes.comma:
        return token = SyntaxKind.CommaToken;
      case CharacterCodes.dot:
        return token = SyntaxKind.DotToken;
      case CharacterCodes.backtick:
        return token = SyntaxKind.BacktickToken;
      case CharacterCodes.hash:
        return token = SyntaxKind.HashToken;
      case CharacterCodes.backslash:
        pos--;
        {
          const extendedCookedChar = peekExtendedUnicodeEscape();
          if (extendedCookedChar >= 0 && isIdentifierStart(extendedCookedChar)) {
            tokenValue = scanExtendedUnicodeEscape() + scanIdentifierParts();
            return token = getIdentifierToken();
          }
          const cookedChar = peekUnicodeEscape();
          if (cookedChar >= 0 && isIdentifierStart(cookedChar)) {
            pos += 6;
            tokenFlags |= TokenFlags.UnicodeEscape;
            tokenValue = String.fromCharCode(cookedChar) + scanIdentifierParts();
            return token = getIdentifierToken();
          }
        }
        pos++;
        return token = SyntaxKind.Unknown;
    }
    if (isIdentifierStart(ch)) {
      let char = ch;
      while (pos < end && (isIdentifierPart(char = codePointUnchecked(pos)) || char === CharacterCodes.minus))
        pos += charSize(char);
      tokenValue = text.substring(tokenStart, pos);
      if (char === CharacterCodes.backslash) {
        tokenValue += scanIdentifierParts();
      }
      return token = getIdentifierToken();
    } else {
      return token = SyntaxKind.Unknown;
    }
  }
  function speculationHelper(callback, isLookahead) {
    const savePos = pos;
    const saveStartPos = fullStartPos;
    const saveTokenPos = tokenStart;
    const saveToken = token;
    const saveTokenValue = tokenValue;
    const saveTokenFlags = tokenFlags;
    const result = callback();
    if (!result || isLookahead) {
      pos = savePos;
      fullStartPos = saveStartPos;
      tokenStart = saveTokenPos;
      token = saveToken;
      tokenValue = saveTokenValue;
      tokenFlags = saveTokenFlags;
    }
    return result;
  }
  function scanRange(start2, length2, callback) {
    const saveEnd = end;
    const savePos = pos;
    const saveStartPos = fullStartPos;
    const saveTokenPos = tokenStart;
    const saveToken = token;
    const saveTokenValue = tokenValue;
    const saveTokenFlags = tokenFlags;
    const saveErrorExpectations = commentDirectives;
    setText(text, start2, length2);
    const result = callback();
    end = saveEnd;
    pos = savePos;
    fullStartPos = saveStartPos;
    tokenStart = saveTokenPos;
    token = saveToken;
    tokenValue = saveTokenValue;
    tokenFlags = saveTokenFlags;
    commentDirectives = saveErrorExpectations;
    return result;
  }
  function lookAhead(callback) {
    return speculationHelper(
      callback,
      /*isLookahead*/
      true
    );
  }
  function tryScan(callback) {
    return speculationHelper(
      callback,
      /*isLookahead*/
      false
    );
  }
  function getText() {
    return text;
  }
  function clearCommentDirectives() {
    commentDirectives = void 0;
  }
  function setText(newText, start2, length2) {
    text = newText || "";
    end = length2 === void 0 ? text.length : start2 + length2;
    resetTokenState(start2 || 0);
  }
  function setLanguageVariant(variant) {
    languageVariant = variant;
  }
  function resetTokenState(position) {
    pos = position;
    fullStartPos = position;
    tokenStart = position;
    token = SyntaxKind.Unknown;
    tokenValue = void 0;
    tokenFlags = TokenFlags.None;
  }
  function setSkipJsDocLeadingAsterisks(skip) {
    skipJsDocLeadingAsterisks += skip ? 1 : -1;
  }
}

// packages/typescript-hooks/src/shared/typescript-parser.ts
import { readFileSync } from "node:fs";
import { brotliDecompressSync } from "node:zlib";

// packages/typescript-hooks/node_modules/typescript/dist/api/sync/generatorSupport.js
function cacheGeneratorMethod(owner, name, sync, gen) {
  const method = Object.assign(sync, { gen });
  Object.defineProperty(owner, name, { configurable: true, value: method });
  return method;
}
function* apiRequest(method, params) {
  return yield { method, params };
}
var deferredGeneratorMarker = /* @__PURE__ */ Symbol();
var executedMarker = /* @__PURE__ */ Symbol();
var executedNonExtensibleGenerators = /* @__PURE__ */ new WeakSet();
function markExecuted(generator) {
  if (!Object.isExtensible(generator)) {
    if (executedNonExtensibleGenerators.has(generator))
      return false;
    executedNonExtensibleGenerators.add(generator);
    return true;
  }
  const target = generator;
  if (target[executedMarker])
    return false;
  target[executedMarker] = true;
  return true;
}
var allGeneratorMarker = /* @__PURE__ */ Symbol();
var AllRequestGenerator = class {
  [allGeneratorMarker] = true;
  generators;
  done = false;
  constructor(generators) {
    this.generators = generators;
  }
  next(value) {
    if (this.generators) {
      const generators = this.generators;
      this.generators = void 0;
      return { done: false, value: { method: "__all", generators } };
    }
    if (this.done)
      return { done: true, value: void 0 };
    this.done = true;
    return { done: true, value };
  }
  return(value) {
    this.generators = void 0;
    this.done = true;
    return { done: true, value };
  }
  throw(error2) {
    this.generators = void 0;
    this.done = true;
    throw error2;
  }
  [Symbol.iterator]() {
    return this;
  }
  [Symbol.dispose]() {
    this.return(void 0);
  }
};
function executeRequestGenerators(requestGenerators, executeRequests) {
  let firstGenerator;
  let lastGenerator;
  const root = startGroup(requestGenerators);
  if (root.failed)
    throw root.error;
  while (firstGenerator) {
    const requests = [];
    const responseIndexByDeduplicationKey = /* @__PURE__ */ new Map();
    const addRequest = (request) => {
      const deduplicationKey = getRequestDeduplicationKey(request);
      let responseIndex = deduplicationKey === void 0 ? void 0 : responseIndexByDeduplicationKey.get(deduplicationKey);
      if (responseIndex === void 0) {
        responseIndex = requests.length;
        requests.push(request);
        if (deduplicationKey !== void 0)
          responseIndexByDeduplicationKey.set(deduplicationKey, responseIndex);
      }
      return responseIndex;
    };
    const roundGenerators = [];
    const responseIndices = [];
    for (let state = firstGenerator; state; state = state.next) {
      if (state.request === void 0)
        continue;
      roundGenerators.push(state);
      responseIndices.push(isRequestGroup(state.request) ? state.request.map(addRequest) : addRequest(state.request));
    }
    const responses = requests.length ? executeRequests(requests) : [];
    for (let index = 0; index < roundGenerators.length; index++) {
      const state = roundGenerators[index];
      if (!state.active)
        continue;
      const responseIndex = responseIndices[index];
      if (typeof responseIndex === "number") {
        const response = responses[responseIndex];
        advanceGenerator(state, response.result, response.error ? { error: new Error(response.error) } : void 0);
      } else {
        advanceGenerator(state, responseIndex.map((index2) => responses[index2]));
      }
    }
  }
  return getGroupResults(root);
  function advanceGenerator(state, value, failure) {
    state.request = void 0;
    state.group = void 0;
    while (true) {
      let next;
      try {
        next = failure ? state.generator.throw(failure.error) : state.generator.next(value);
      } catch (error2) {
        removeGenerator(state);
        if (!state.parent)
          throw error2;
        failGroup(state.parent, error2);
        return;
      }
      value = void 0;
      failure = void 0;
      if (next.done) {
        removeGenerator(state);
        const parent = state.parent;
        if (parent) {
          if (state.resultIndex !== -1)
            parent.results[state.resultIndex] = next.value;
          if (--parent.remaining === 0 && !parent.initializing) {
            const results = getGroupResults(parent);
            if (parent.parent)
              advanceGenerator(parent.parent, results);
          }
        }
        return;
      }
      const request = next.value;
      if (isRequestGroup(request)) {
        state.request = request;
        return;
      }
      switch (request.method) {
        case "__defer":
          addGenerator(request.deferred);
          break;
        case "__all": {
          const group = startGroup(request.generators, state);
          if (!group.failed && group.remaining)
            return;
          state.group = void 0;
          value = group.failed ? void 0 : getGroupResults(group);
          failure = group.failed ? { error: group.error } : void 0;
          break;
        }
        default:
          state.request = request;
          return;
      }
    }
  }
  function addGenerator(generator, parent) {
    if (!markExecuted(generator)) {
      const error2 = new Error("Cannot execute the same generator instance more than once");
      if (!parent)
        throw error2;
      failGroup(parent, error2);
      return;
    }
    const next = parent?.parent;
    const previous = next ? next.previous : lastGenerator;
    const state = {
      generator,
      parent,
      resultIndex: parent && !isDeferredGenerator(generator) ? parent.results.push(void 0) - 1 : -1,
      previous,
      next,
      active: true
    };
    if (previous)
      previous.next = state;
    else
      firstGenerator = state;
    if (next)
      next.previous = state;
    else
      lastGenerator = state;
    parent?.children.push(state);
    advanceGenerator(state);
  }
  function removeGenerator(state) {
    if (!state.active)
      return;
    if (state.previous)
      state.previous.next = state.next;
    else
      firstGenerator = state.next;
    if (state.next)
      state.next.previous = state.previous;
    else
      lastGenerator = state.previous;
    state.previous = void 0;
    state.next = void 0;
    state.active = false;
  }
  function startGroup(generators, parent) {
    const group = { parent, children: [], results: [], remaining: generators.length, initializing: true, failed: false };
    if (parent)
      parent.group = group;
    while (parent && generators.length === 1) {
      const generator = generators[0];
      if (!generator[allGeneratorMarker])
        break;
      const wrapper = generator;
      const pending = wrapper.generators;
      if (!pending)
        break;
      if (!markExecuted(wrapper)) {
        failGroup(group, new Error("Cannot execute the same generator instance more than once"));
        group.initializing = false;
        return group;
      }
      wrapper.next();
      (group.wrappers ??= []).push(wrapper);
      generators = pending;
    }
    group.remaining = generators.length;
    for (const generator of generators) {
      addGenerator(generator, group);
      if (group.failed)
        break;
    }
    group.initializing = false;
    if (!group.failed && !group.remaining)
      getGroupResults(group);
    return group;
  }
  function getGroupResults(group) {
    let results = group.results;
    if (group.wrappers) {
      for (let index = group.wrappers.length - 1; index >= 0; index--) {
        results = [group.wrappers[index].next(results).value];
      }
      group.results = results;
      group.wrappers = void 0;
    }
    return results;
  }
  function failGroup(group, error2) {
    group.failed = true;
    group.error = error2;
    cancelGroup(group);
    if (group.wrappers) {
      for (let index = group.wrappers.length - 1; index >= 0; index--) {
        try {
          group.wrappers[index].throw(error2);
        } catch (failure) {
          error2 = failure;
        }
      }
      group.error = error2;
    }
    if (!group.initializing) {
      if (!group.parent)
        throw error2;
      advanceGenerator(
        group.parent,
        /*value*/
        void 0,
        { error: error2 }
      );
    }
  }
  function cancelGroup(group) {
    for (const child of group.children) {
      removeGenerator(child);
      if (child.group)
        cancelGroup(child.group);
    }
  }
}
function isDeferredGenerator(generator) {
  return !!generator[deferredGeneratorMarker];
}
function isRequestGroup(request) {
  return Array.isArray(request);
}
function getRequestDeduplicationKey(request) {
  switch (request.method) {
    case "initialize":
      return request.method;
    default:
      return void 0;
  }
}
var DeferredRequestGenerator = class {
  [deferredGeneratorMarker] = true;
  generator;
  constructor(generator) {
    this.generator = generator;
  }
  next() {
    if (this.generator) {
      const generator = this.generator;
      this.generator = void 0;
      return { done: false, value: { method: "__defer", deferred: generator } };
    }
    return { done: true, value: void 0 };
  }
  return(value) {
    this.generator = void 0;
    return { done: true, value };
  }
  throw(error2) {
    this.generator = void 0;
    throw error2;
  }
  [Symbol.iterator]() {
    return this;
  }
  [Symbol.dispose]() {
    this.return(
      /*value*/
      void 0
    );
  }
};

// packages/typescript-hooks/node_modules/typescript/enums/checkFlags.js
var CheckFlags;
(function(CheckFlags2) {
  CheckFlags2[CheckFlags2["None"] = 0] = "None";
  CheckFlags2[CheckFlags2["Instantiated"] = 1] = "Instantiated";
  CheckFlags2[CheckFlags2["SyntheticProperty"] = 2] = "SyntheticProperty";
  CheckFlags2[CheckFlags2["SyntheticMethod"] = 4] = "SyntheticMethod";
  CheckFlags2[CheckFlags2["Readonly"] = 8] = "Readonly";
  CheckFlags2[CheckFlags2["ReadPartial"] = 16] = "ReadPartial";
  CheckFlags2[CheckFlags2["WritePartial"] = 32] = "WritePartial";
  CheckFlags2[CheckFlags2["HasNonUniformType"] = 64] = "HasNonUniformType";
  CheckFlags2[CheckFlags2["HasLiteralType"] = 128] = "HasLiteralType";
  CheckFlags2[CheckFlags2["ContainsPublic"] = 256] = "ContainsPublic";
  CheckFlags2[CheckFlags2["ContainsProtected"] = 512] = "ContainsProtected";
  CheckFlags2[CheckFlags2["ContainsPrivate"] = 1024] = "ContainsPrivate";
  CheckFlags2[CheckFlags2["ContainsWritePublic"] = 2048] = "ContainsWritePublic";
  CheckFlags2[CheckFlags2["ContainsWriteProtected"] = 4096] = "ContainsWriteProtected";
  CheckFlags2[CheckFlags2["ContainsWritePrivate"] = 8192] = "ContainsWritePrivate";
  CheckFlags2[CheckFlags2["ContainsStatic"] = 16384] = "ContainsStatic";
  CheckFlags2[CheckFlags2["Late"] = 32768] = "Late";
  CheckFlags2[CheckFlags2["ReverseMapped"] = 65536] = "ReverseMapped";
  CheckFlags2[CheckFlags2["OptionalParameter"] = 131072] = "OptionalParameter";
  CheckFlags2[CheckFlags2["RestParameter"] = 262144] = "RestParameter";
  CheckFlags2[CheckFlags2["DeferredType"] = 524288] = "DeferredType";
  CheckFlags2[CheckFlags2["HasNeverType"] = 1048576] = "HasNeverType";
  CheckFlags2[CheckFlags2["Mapped"] = 2097152] = "Mapped";
  CheckFlags2[CheckFlags2["StripOptional"] = 4194304] = "StripOptional";
  CheckFlags2[CheckFlags2["Unresolved"] = 8388608] = "Unresolved";
  CheckFlags2[CheckFlags2["IsDiscriminantComputed"] = 16777216] = "IsDiscriminantComputed";
  CheckFlags2[CheckFlags2["IsDiscriminant"] = 33554432] = "IsDiscriminant";
  CheckFlags2[CheckFlags2["IndexSymbol"] = 67108864] = "IndexSymbol";
  CheckFlags2[CheckFlags2["Synthetic"] = 6] = "Synthetic";
  CheckFlags2[CheckFlags2["NonUniformAndLiteral"] = 192] = "NonUniformAndLiteral";
  CheckFlags2[CheckFlags2["Partial"] = 48] = "Partial";
})(CheckFlags || (CheckFlags = {}));

// packages/typescript-hooks/node_modules/typescript/enums/completionItemKind.js
var CompletionItemKind;
(function(CompletionItemKind2) {
  CompletionItemKind2[CompletionItemKind2["Text"] = 1] = "Text";
  CompletionItemKind2[CompletionItemKind2["Method"] = 2] = "Method";
  CompletionItemKind2[CompletionItemKind2["Function"] = 3] = "Function";
  CompletionItemKind2[CompletionItemKind2["Constructor"] = 4] = "Constructor";
  CompletionItemKind2[CompletionItemKind2["Field"] = 5] = "Field";
  CompletionItemKind2[CompletionItemKind2["Variable"] = 6] = "Variable";
  CompletionItemKind2[CompletionItemKind2["Class"] = 7] = "Class";
  CompletionItemKind2[CompletionItemKind2["Interface"] = 8] = "Interface";
  CompletionItemKind2[CompletionItemKind2["Module"] = 9] = "Module";
  CompletionItemKind2[CompletionItemKind2["Property"] = 10] = "Property";
  CompletionItemKind2[CompletionItemKind2["Unit"] = 11] = "Unit";
  CompletionItemKind2[CompletionItemKind2["Value"] = 12] = "Value";
  CompletionItemKind2[CompletionItemKind2["Enum"] = 13] = "Enum";
  CompletionItemKind2[CompletionItemKind2["Keyword"] = 14] = "Keyword";
  CompletionItemKind2[CompletionItemKind2["Snippet"] = 15] = "Snippet";
  CompletionItemKind2[CompletionItemKind2["Color"] = 16] = "Color";
  CompletionItemKind2[CompletionItemKind2["File"] = 17] = "File";
  CompletionItemKind2[CompletionItemKind2["Reference"] = 18] = "Reference";
  CompletionItemKind2[CompletionItemKind2["Folder"] = 19] = "Folder";
  CompletionItemKind2[CompletionItemKind2["EnumMember"] = 20] = "EnumMember";
  CompletionItemKind2[CompletionItemKind2["Constant"] = 21] = "Constant";
  CompletionItemKind2[CompletionItemKind2["Struct"] = 22] = "Struct";
  CompletionItemKind2[CompletionItemKind2["Event"] = 23] = "Event";
  CompletionItemKind2[CompletionItemKind2["Operator"] = 24] = "Operator";
  CompletionItemKind2[CompletionItemKind2["TypeParameter"] = 25] = "TypeParameter";
})(CompletionItemKind || (CompletionItemKind = {}));

// packages/typescript-hooks/node_modules/typescript/enums/diagnosticCategory.js
var DiagnosticCategory;
(function(DiagnosticCategory2) {
  DiagnosticCategory2[DiagnosticCategory2["Warning"] = 0] = "Warning";
  DiagnosticCategory2[DiagnosticCategory2["Error"] = 1] = "Error";
  DiagnosticCategory2[DiagnosticCategory2["Suggestion"] = 2] = "Suggestion";
  DiagnosticCategory2[DiagnosticCategory2["Message"] = 3] = "Message";
})(DiagnosticCategory || (DiagnosticCategory = {}));

// packages/typescript-hooks/node_modules/typescript/enums/elementFlags.js
var ElementFlags;
(function(ElementFlags2) {
  ElementFlags2[ElementFlags2["None"] = 0] = "None";
  ElementFlags2[ElementFlags2["Required"] = 1] = "Required";
  ElementFlags2[ElementFlags2["Optional"] = 2] = "Optional";
  ElementFlags2[ElementFlags2["Rest"] = 4] = "Rest";
  ElementFlags2[ElementFlags2["Variadic"] = 8] = "Variadic";
  ElementFlags2[ElementFlags2["Fixed"] = 3] = "Fixed";
  ElementFlags2[ElementFlags2["Variable"] = 12] = "Variable";
  ElementFlags2[ElementFlags2["NonRequired"] = 14] = "NonRequired";
  ElementFlags2[ElementFlags2["NonRest"] = 11] = "NonRest";
})(ElementFlags || (ElementFlags = {}));

// packages/typescript-hooks/node_modules/typescript/enums/emitFlags.js
var EmitFlags;
(function(EmitFlags2) {
  EmitFlags2[EmitFlags2["SingleLine"] = 1] = "SingleLine";
  EmitFlags2[EmitFlags2["MultiLine"] = 2] = "MultiLine";
  EmitFlags2[EmitFlags2["NoLeadingSourceMap"] = 4] = "NoLeadingSourceMap";
  EmitFlags2[EmitFlags2["NoTrailingSourceMap"] = 8] = "NoTrailingSourceMap";
  EmitFlags2[EmitFlags2["NoNestedSourceMaps"] = 16] = "NoNestedSourceMaps";
  EmitFlags2[EmitFlags2["NoTokenLeadingSourceMaps"] = 32] = "NoTokenLeadingSourceMaps";
  EmitFlags2[EmitFlags2["NoTokenTrailingSourceMaps"] = 64] = "NoTokenTrailingSourceMaps";
  EmitFlags2[EmitFlags2["NoLeadingComments"] = 128] = "NoLeadingComments";
  EmitFlags2[EmitFlags2["NoTrailingComments"] = 256] = "NoTrailingComments";
  EmitFlags2[EmitFlags2["NoNestedComments"] = 512] = "NoNestedComments";
  EmitFlags2[EmitFlags2["HelperName"] = 1024] = "HelperName";
  EmitFlags2[EmitFlags2["ExportName"] = 2048] = "ExportName";
  EmitFlags2[EmitFlags2["LocalName"] = 4096] = "LocalName";
  EmitFlags2[EmitFlags2["Indented"] = 8192] = "Indented";
  EmitFlags2[EmitFlags2["NoIndentation"] = 16384] = "NoIndentation";
  EmitFlags2[EmitFlags2["ReuseTempVariableScope"] = 32768] = "ReuseTempVariableScope";
  EmitFlags2[EmitFlags2["CustomPrologue"] = 65536] = "CustomPrologue";
  EmitFlags2[EmitFlags2["NoAsciiEscaping"] = 131072] = "NoAsciiEscaping";
  EmitFlags2[EmitFlags2["ExternalHelpers"] = 262144] = "ExternalHelpers";
  EmitFlags2[EmitFlags2["StartOnNewLine"] = 524288] = "StartOnNewLine";
  EmitFlags2[EmitFlags2["IndirectCall"] = 1048576] = "IndirectCall";
  EmitFlags2[EmitFlags2["AsyncFunctionBody"] = 2097152] = "AsyncFunctionBody";
  EmitFlags2[EmitFlags2["NoLexicalArguments"] = 4194304] = "NoLexicalArguments";
  EmitFlags2[EmitFlags2["TransformPrivateStaticElements"] = 8388608] = "TransformPrivateStaticElements";
  EmitFlags2[EmitFlags2["NoLexicalThis"] = 16777216] = "NoLexicalThis";
  EmitFlags2[EmitFlags2["None"] = 0] = "None";
  EmitFlags2[EmitFlags2["NoSourceMap"] = 12] = "NoSourceMap";
  EmitFlags2[EmitFlags2["NoTokenSourceMaps"] = 96] = "NoTokenSourceMaps";
  EmitFlags2[EmitFlags2["NoComments"] = 384] = "NoComments";
})(EmitFlags || (EmitFlags = {}));

// packages/typescript-hooks/node_modules/typescript/enums/emitOnly.js
var EmitOnly;
(function(EmitOnly2) {
  EmitOnly2[EmitOnly2["All"] = 0] = "All";
  EmitOnly2[EmitOnly2["OnlyJs"] = 1] = "OnlyJs";
  EmitOnly2[EmitOnly2["OnlyDts"] = 2] = "OnlyDts";
})(EmitOnly || (EmitOnly = {}));

// packages/typescript-hooks/node_modules/typescript/enums/indexKind.js
var IndexKind;
(function(IndexKind2) {
  IndexKind2[IndexKind2["String"] = 0] = "String";
  IndexKind2[IndexKind2["Number"] = 1] = "Number";
})(IndexKind || (IndexKind = {}));

// packages/typescript-hooks/node_modules/typescript/enums/jsxEmit.js
var JsxEmit;
(function(JsxEmit2) {
  JsxEmit2[JsxEmit2["None"] = 0] = "None";
  JsxEmit2[JsxEmit2["Preserve"] = 1] = "Preserve";
  JsxEmit2[JsxEmit2["React"] = 2] = "React";
  JsxEmit2[JsxEmit2["ReactNative"] = 3] = "ReactNative";
  JsxEmit2[JsxEmit2["ReactJSX"] = 4] = "ReactJSX";
  JsxEmit2[JsxEmit2["ReactJSXDev"] = 5] = "ReactJSXDev";
})(JsxEmit || (JsxEmit = {}));

// packages/typescript-hooks/node_modules/typescript/enums/moduleKind.js
var ModuleKind;
(function(ModuleKind2) {
  ModuleKind2[ModuleKind2["None"] = 0] = "None";
  ModuleKind2[ModuleKind2["CommonJS"] = 1] = "CommonJS";
  ModuleKind2[ModuleKind2["AMD"] = 2] = "AMD";
  ModuleKind2[ModuleKind2["UMD"] = 3] = "UMD";
  ModuleKind2[ModuleKind2["System"] = 4] = "System";
  ModuleKind2[ModuleKind2["ES2015"] = 5] = "ES2015";
  ModuleKind2[ModuleKind2["ES2020"] = 6] = "ES2020";
  ModuleKind2[ModuleKind2["ES2022"] = 7] = "ES2022";
  ModuleKind2[ModuleKind2["ESNext"] = 99] = "ESNext";
  ModuleKind2[ModuleKind2["Node16"] = 100] = "Node16";
  ModuleKind2[ModuleKind2["Node18"] = 101] = "Node18";
  ModuleKind2[ModuleKind2["Node20"] = 102] = "Node20";
  ModuleKind2[ModuleKind2["NodeNext"] = 199] = "NodeNext";
  ModuleKind2[ModuleKind2["Preserve"] = 200] = "Preserve";
})(ModuleKind || (ModuleKind = {}));

// packages/typescript-hooks/node_modules/typescript/enums/moduleResolutionKind.js
var ModuleResolutionKind;
(function(ModuleResolutionKind2) {
  ModuleResolutionKind2[ModuleResolutionKind2["Unknown"] = 0] = "Unknown";
  ModuleResolutionKind2[ModuleResolutionKind2["Classic"] = 1] = "Classic";
  ModuleResolutionKind2[ModuleResolutionKind2["Node10"] = 2] = "Node10";
  ModuleResolutionKind2[ModuleResolutionKind2["Node16"] = 3] = "Node16";
  ModuleResolutionKind2[ModuleResolutionKind2["NodeNext"] = 99] = "NodeNext";
  ModuleResolutionKind2[ModuleResolutionKind2["Bundler"] = 100] = "Bundler";
})(ModuleResolutionKind || (ModuleResolutionKind = {}));

// packages/typescript-hooks/node_modules/typescript/enums/newLineKind.js
var NewLineKind;
(function(NewLineKind2) {
  NewLineKind2[NewLineKind2["None"] = 0] = "None";
  NewLineKind2[NewLineKind2["CRLF"] = 1] = "CRLF";
  NewLineKind2[NewLineKind2["LF"] = 2] = "LF";
})(NewLineKind || (NewLineKind = {}));

// packages/typescript-hooks/node_modules/typescript/enums/nodeBuilderFlags.js
var NodeBuilderFlags;
(function(NodeBuilderFlags2) {
  NodeBuilderFlags2[NodeBuilderFlags2["None"] = 0] = "None";
  NodeBuilderFlags2[NodeBuilderFlags2["NoTruncation"] = 1] = "NoTruncation";
  NodeBuilderFlags2[NodeBuilderFlags2["WriteArrayAsGenericType"] = 2] = "WriteArrayAsGenericType";
  NodeBuilderFlags2[NodeBuilderFlags2["GenerateNamesForShadowedTypeParams"] = 4] = "GenerateNamesForShadowedTypeParams";
  NodeBuilderFlags2[NodeBuilderFlags2["UseStructuralFallback"] = 8] = "UseStructuralFallback";
  NodeBuilderFlags2[NodeBuilderFlags2["ForbidIndexedAccessSymbolReferences"] = 16] = "ForbidIndexedAccessSymbolReferences";
  NodeBuilderFlags2[NodeBuilderFlags2["WriteTypeArgumentsOfSignature"] = 32] = "WriteTypeArgumentsOfSignature";
  NodeBuilderFlags2[NodeBuilderFlags2["UseFullyQualifiedType"] = 64] = "UseFullyQualifiedType";
  NodeBuilderFlags2[NodeBuilderFlags2["UseOnlyExternalAliasing"] = 128] = "UseOnlyExternalAliasing";
  NodeBuilderFlags2[NodeBuilderFlags2["SuppressAnyReturnType"] = 256] = "SuppressAnyReturnType";
  NodeBuilderFlags2[NodeBuilderFlags2["WriteTypeParametersInQualifiedName"] = 512] = "WriteTypeParametersInQualifiedName";
  NodeBuilderFlags2[NodeBuilderFlags2["MultilineObjectLiterals"] = 1024] = "MultilineObjectLiterals";
  NodeBuilderFlags2[NodeBuilderFlags2["WriteClassExpressionAsTypeLiteral"] = 2048] = "WriteClassExpressionAsTypeLiteral";
  NodeBuilderFlags2[NodeBuilderFlags2["UseTypeOfFunction"] = 4096] = "UseTypeOfFunction";
  NodeBuilderFlags2[NodeBuilderFlags2["OmitParameterModifiers"] = 8192] = "OmitParameterModifiers";
  NodeBuilderFlags2[NodeBuilderFlags2["UseAliasDefinedOutsideCurrentScope"] = 16384] = "UseAliasDefinedOutsideCurrentScope";
  NodeBuilderFlags2[NodeBuilderFlags2["UseSingleQuotesForStringLiteralType"] = 268435456] = "UseSingleQuotesForStringLiteralType";
  NodeBuilderFlags2[NodeBuilderFlags2["NoTypeReduction"] = 536870912] = "NoTypeReduction";
  NodeBuilderFlags2[NodeBuilderFlags2["UseInstantiationExpressions"] = 1073741824] = "UseInstantiationExpressions";
  NodeBuilderFlags2[NodeBuilderFlags2["OmitThisParameter"] = 33554432] = "OmitThisParameter";
  NodeBuilderFlags2[NodeBuilderFlags2["WriteCallStyleSignature"] = 134217728] = "WriteCallStyleSignature";
  NodeBuilderFlags2[NodeBuilderFlags2["AllowThisInObjectLiteral"] = 32768] = "AllowThisInObjectLiteral";
  NodeBuilderFlags2[NodeBuilderFlags2["AllowQualifiedNameInPlaceOfIdentifier"] = 65536] = "AllowQualifiedNameInPlaceOfIdentifier";
  NodeBuilderFlags2[NodeBuilderFlags2["AllowAnonymousIdentifier"] = 131072] = "AllowAnonymousIdentifier";
  NodeBuilderFlags2[NodeBuilderFlags2["AllowEmptyUnionOrIntersection"] = 262144] = "AllowEmptyUnionOrIntersection";
  NodeBuilderFlags2[NodeBuilderFlags2["AllowEmptyTuple"] = 524288] = "AllowEmptyTuple";
  NodeBuilderFlags2[NodeBuilderFlags2["AllowUniqueESSymbolType"] = 1048576] = "AllowUniqueESSymbolType";
  NodeBuilderFlags2[NodeBuilderFlags2["AllowEmptyIndexInfoType"] = 2097152] = "AllowEmptyIndexInfoType";
  NodeBuilderFlags2[NodeBuilderFlags2["AllowNodeModulesRelativePaths"] = 67108864] = "AllowNodeModulesRelativePaths";
  NodeBuilderFlags2[NodeBuilderFlags2["IgnoreErrors"] = 70221824] = "IgnoreErrors";
  NodeBuilderFlags2[NodeBuilderFlags2["InObjectTypeLiteral"] = 4194304] = "InObjectTypeLiteral";
  NodeBuilderFlags2[NodeBuilderFlags2["InTypeAlias"] = 8388608] = "InTypeAlias";
  NodeBuilderFlags2[NodeBuilderFlags2["InInitialEntityName"] = 16777216] = "InInitialEntityName";
})(NodeBuilderFlags || (NodeBuilderFlags = {}));

// packages/typescript-hooks/node_modules/typescript/enums/objectFlags.js
var ObjectFlags;
(function(ObjectFlags2) {
  ObjectFlags2[ObjectFlags2["None"] = 0] = "None";
  ObjectFlags2[ObjectFlags2["Class"] = 1] = "Class";
  ObjectFlags2[ObjectFlags2["Interface"] = 2] = "Interface";
  ObjectFlags2[ObjectFlags2["Reference"] = 4] = "Reference";
  ObjectFlags2[ObjectFlags2["Tuple"] = 8] = "Tuple";
  ObjectFlags2[ObjectFlags2["Anonymous"] = 16] = "Anonymous";
  ObjectFlags2[ObjectFlags2["Mapped"] = 32] = "Mapped";
  ObjectFlags2[ObjectFlags2["Instantiated"] = 64] = "Instantiated";
  ObjectFlags2[ObjectFlags2["ObjectLiteral"] = 128] = "ObjectLiteral";
  ObjectFlags2[ObjectFlags2["EvolvingArray"] = 256] = "EvolvingArray";
  ObjectFlags2[ObjectFlags2["ObjectLiteralPatternWithComputedProperties"] = 512] = "ObjectLiteralPatternWithComputedProperties";
  ObjectFlags2[ObjectFlags2["ReverseMapped"] = 1024] = "ReverseMapped";
  ObjectFlags2[ObjectFlags2["JsxAttributes"] = 2048] = "JsxAttributes";
  ObjectFlags2[ObjectFlags2["JSLiteral"] = 4096] = "JSLiteral";
  ObjectFlags2[ObjectFlags2["FreshLiteral"] = 8192] = "FreshLiteral";
  ObjectFlags2[ObjectFlags2["ArrayLiteral"] = 16384] = "ArrayLiteral";
  ObjectFlags2[ObjectFlags2["PrimitiveUnion"] = 32768] = "PrimitiveUnion";
  ObjectFlags2[ObjectFlags2["ContainsWideningType"] = 65536] = "ContainsWideningType";
  ObjectFlags2[ObjectFlags2["ContainsObjectOrArrayLiteral"] = 131072] = "ContainsObjectOrArrayLiteral";
  ObjectFlags2[ObjectFlags2["NonInferrableType"] = 262144] = "NonInferrableType";
  ObjectFlags2[ObjectFlags2["CouldContainTypeVariablesComputed"] = 524288] = "CouldContainTypeVariablesComputed";
  ObjectFlags2[ObjectFlags2["CouldContainTypeVariables"] = 1048576] = "CouldContainTypeVariables";
  ObjectFlags2[ObjectFlags2["MembersResolved"] = 2097152] = "MembersResolved";
  ObjectFlags2[ObjectFlags2["ClassOrInterface"] = 3] = "ClassOrInterface";
  ObjectFlags2[ObjectFlags2["RequiresWidening"] = 196608] = "RequiresWidening";
  ObjectFlags2[ObjectFlags2["PropagatingFlags"] = 458752] = "PropagatingFlags";
  ObjectFlags2[ObjectFlags2["InstantiatedMapped"] = 96] = "InstantiatedMapped";
  ObjectFlags2[ObjectFlags2["InstantiationExpressionType"] = 16777216] = "InstantiationExpressionType";
  ObjectFlags2[ObjectFlags2["SingleSignatureType"] = 33554432] = "SingleSignatureType";
  ObjectFlags2[ObjectFlags2["ObjectTypeKindMask"] = 50332991] = "ObjectTypeKindMask";
  ObjectFlags2[ObjectFlags2["ContainsSpread"] = 4194304] = "ContainsSpread";
  ObjectFlags2[ObjectFlags2["ObjectRestType"] = 8388608] = "ObjectRestType";
  ObjectFlags2[ObjectFlags2["IsClassInstanceClone"] = 67108864] = "IsClassInstanceClone";
  ObjectFlags2[ObjectFlags2["IdenticalBaseTypeCalculated"] = 134217728] = "IdenticalBaseTypeCalculated";
  ObjectFlags2[ObjectFlags2["IdenticalBaseTypeExists"] = 268435456] = "IdenticalBaseTypeExists";
  ObjectFlags2[ObjectFlags2["FromTypeNode"] = 536870912] = "FromTypeNode";
  ObjectFlags2[ObjectFlags2["IsGenericTypeComputed"] = 4194304] = "IsGenericTypeComputed";
  ObjectFlags2[ObjectFlags2["IsGenericObjectType"] = 8388608] = "IsGenericObjectType";
  ObjectFlags2[ObjectFlags2["IsGenericIndexType"] = 16777216] = "IsGenericIndexType";
  ObjectFlags2[ObjectFlags2["IsGenericType"] = 25165824] = "IsGenericType";
  ObjectFlags2[ObjectFlags2["ContainsIntersections"] = 33554432] = "ContainsIntersections";
  ObjectFlags2[ObjectFlags2["IsUnknownLikeUnionComputed"] = 67108864] = "IsUnknownLikeUnionComputed";
  ObjectFlags2[ObjectFlags2["IsUnknownLikeUnion"] = 134217728] = "IsUnknownLikeUnion";
  ObjectFlags2[ObjectFlags2["IsUniformEnumComputed"] = 268435456] = "IsUniformEnumComputed";
  ObjectFlags2[ObjectFlags2["IsUniformEnum"] = 536870912] = "IsUniformEnum";
  ObjectFlags2[ObjectFlags2["IsNeverIntersectionComputed"] = 33554432] = "IsNeverIntersectionComputed";
  ObjectFlags2[ObjectFlags2["IsNeverIntersection"] = 67108864] = "IsNeverIntersection";
  ObjectFlags2[ObjectFlags2["IsConstrainedTypeVariable"] = 134217728] = "IsConstrainedTypeVariable";
})(ObjectFlags || (ObjectFlags = {}));

// packages/typescript-hooks/node_modules/typescript/enums/signatureFlags.js
var SignatureFlags;
(function(SignatureFlags2) {
  SignatureFlags2[SignatureFlags2["None"] = 0] = "None";
  SignatureFlags2[SignatureFlags2["HasRestParameter"] = 1] = "HasRestParameter";
  SignatureFlags2[SignatureFlags2["HasLiteralTypes"] = 2] = "HasLiteralTypes";
  SignatureFlags2[SignatureFlags2["Construct"] = 4] = "Construct";
  SignatureFlags2[SignatureFlags2["Abstract"] = 8] = "Abstract";
  SignatureFlags2[SignatureFlags2["IsInnerCallChain"] = 16] = "IsInnerCallChain";
  SignatureFlags2[SignatureFlags2["IsOuterCallChain"] = 32] = "IsOuterCallChain";
  SignatureFlags2[SignatureFlags2["IsUntypedSignatureInJSFile"] = 64] = "IsUntypedSignatureInJSFile";
  SignatureFlags2[SignatureFlags2["IsNonInferrable"] = 128] = "IsNonInferrable";
  SignatureFlags2[SignatureFlags2["IsSignatureCandidateForOverloadFailure"] = 256] = "IsSignatureCandidateForOverloadFailure";
  SignatureFlags2[SignatureFlags2["PropagatingFlags"] = 335] = "PropagatingFlags";
  SignatureFlags2[SignatureFlags2["CallChainFlags"] = 48] = "CallChainFlags";
})(SignatureFlags || (SignatureFlags = {}));

// packages/typescript-hooks/node_modules/typescript/enums/signatureKind.js
var SignatureKind;
(function(SignatureKind2) {
  SignatureKind2[SignatureKind2["Call"] = 0] = "Call";
  SignatureKind2[SignatureKind2["Construct"] = 1] = "Construct";
})(SignatureKind || (SignatureKind = {}));

// packages/typescript-hooks/node_modules/typescript/enums/symbolFlags.js
var SymbolFlags;
(function(SymbolFlags2) {
  SymbolFlags2[SymbolFlags2["None"] = 0] = "None";
  SymbolFlags2[SymbolFlags2["FunctionScopedVariable"] = 1] = "FunctionScopedVariable";
  SymbolFlags2[SymbolFlags2["BlockScopedVariable"] = 2] = "BlockScopedVariable";
  SymbolFlags2[SymbolFlags2["Property"] = 4] = "Property";
  SymbolFlags2[SymbolFlags2["EnumMember"] = 8] = "EnumMember";
  SymbolFlags2[SymbolFlags2["Function"] = 16] = "Function";
  SymbolFlags2[SymbolFlags2["Class"] = 32] = "Class";
  SymbolFlags2[SymbolFlags2["Interface"] = 64] = "Interface";
  SymbolFlags2[SymbolFlags2["ConstEnum"] = 128] = "ConstEnum";
  SymbolFlags2[SymbolFlags2["RegularEnum"] = 256] = "RegularEnum";
  SymbolFlags2[SymbolFlags2["ValueModule"] = 512] = "ValueModule";
  SymbolFlags2[SymbolFlags2["NamespaceModule"] = 1024] = "NamespaceModule";
  SymbolFlags2[SymbolFlags2["TypeLiteral"] = 2048] = "TypeLiteral";
  SymbolFlags2[SymbolFlags2["ObjectLiteral"] = 4096] = "ObjectLiteral";
  SymbolFlags2[SymbolFlags2["Method"] = 8192] = "Method";
  SymbolFlags2[SymbolFlags2["Constructor"] = 16384] = "Constructor";
  SymbolFlags2[SymbolFlags2["GetAccessor"] = 32768] = "GetAccessor";
  SymbolFlags2[SymbolFlags2["SetAccessor"] = 65536] = "SetAccessor";
  SymbolFlags2[SymbolFlags2["Signature"] = 131072] = "Signature";
  SymbolFlags2[SymbolFlags2["TypeParameter"] = 262144] = "TypeParameter";
  SymbolFlags2[SymbolFlags2["TypeAlias"] = 524288] = "TypeAlias";
  SymbolFlags2[SymbolFlags2["ExportValue"] = 1048576] = "ExportValue";
  SymbolFlags2[SymbolFlags2["Alias"] = 2097152] = "Alias";
  SymbolFlags2[SymbolFlags2["Prototype"] = 4194304] = "Prototype";
  SymbolFlags2[SymbolFlags2["ExportStar"] = 8388608] = "ExportStar";
  SymbolFlags2[SymbolFlags2["Optional"] = 16777216] = "Optional";
  SymbolFlags2[SymbolFlags2["Transient"] = 33554432] = "Transient";
  SymbolFlags2[SymbolFlags2["Assignment"] = 67108864] = "Assignment";
  SymbolFlags2[SymbolFlags2["ModuleExports"] = 134217728] = "ModuleExports";
  SymbolFlags2[SymbolFlags2["ConstEnumOnlyModule"] = 268435456] = "ConstEnumOnlyModule";
  SymbolFlags2[SymbolFlags2["ReplaceableByMethod"] = 536870912] = "ReplaceableByMethod";
  SymbolFlags2[SymbolFlags2["GlobalLookup"] = 1073741824] = "GlobalLookup";
  SymbolFlags2[SymbolFlags2["NameProxy"] = 1073741824] = "NameProxy";
  SymbolFlags2[SymbolFlags2["All"] = 1073741823] = "All";
  SymbolFlags2[SymbolFlags2["Enum"] = 384] = "Enum";
  SymbolFlags2[SymbolFlags2["Variable"] = 3] = "Variable";
  SymbolFlags2[SymbolFlags2["Value"] = 111551] = "Value";
  SymbolFlags2[SymbolFlags2["Type"] = 788968] = "Type";
  SymbolFlags2[SymbolFlags2["Namespace"] = 1920] = "Namespace";
  SymbolFlags2[SymbolFlags2["Module"] = 1536] = "Module";
  SymbolFlags2[SymbolFlags2["Accessor"] = 98304] = "Accessor";
  SymbolFlags2[SymbolFlags2["FunctionScopedVariableExcludes"] = 111550] = "FunctionScopedVariableExcludes";
  SymbolFlags2[SymbolFlags2["BlockScopedVariableExcludes"] = 111551] = "BlockScopedVariableExcludes";
  SymbolFlags2[SymbolFlags2["ParameterExcludes"] = 111551] = "ParameterExcludes";
  SymbolFlags2[SymbolFlags2["PropertyExcludes"] = 13243] = "PropertyExcludes";
  SymbolFlags2[SymbolFlags2["EnumMemberExcludes"] = 900095] = "EnumMemberExcludes";
  SymbolFlags2[SymbolFlags2["FunctionExcludes"] = 110991] = "FunctionExcludes";
  SymbolFlags2[SymbolFlags2["ClassExcludes"] = 899503] = "ClassExcludes";
  SymbolFlags2[SymbolFlags2["InterfaceExcludes"] = 788872] = "InterfaceExcludes";
  SymbolFlags2[SymbolFlags2["RegularEnumExcludes"] = 899327] = "RegularEnumExcludes";
  SymbolFlags2[SymbolFlags2["ConstEnumExcludes"] = 899967] = "ConstEnumExcludes";
  SymbolFlags2[SymbolFlags2["ValueModuleExcludes"] = 110735] = "ValueModuleExcludes";
  SymbolFlags2[SymbolFlags2["NamespaceModuleExcludes"] = 0] = "NamespaceModuleExcludes";
  SymbolFlags2[SymbolFlags2["MethodExcludes"] = 103359] = "MethodExcludes";
  SymbolFlags2[SymbolFlags2["GetAccessorExcludes"] = 46011] = "GetAccessorExcludes";
  SymbolFlags2[SymbolFlags2["SetAccessorExcludes"] = 78779] = "SetAccessorExcludes";
  SymbolFlags2[SymbolFlags2["AccessorExcludes"] = 111547] = "AccessorExcludes";
  SymbolFlags2[SymbolFlags2["TypeParameterExcludes"] = 526824] = "TypeParameterExcludes";
  SymbolFlags2[SymbolFlags2["TypeAliasExcludes"] = 788968] = "TypeAliasExcludes";
  SymbolFlags2[SymbolFlags2["AliasExcludes"] = 2097152] = "AliasExcludes";
  SymbolFlags2[SymbolFlags2["ModuleMember"] = 2623475] = "ModuleMember";
  SymbolFlags2[SymbolFlags2["ExportHasLocal"] = 944] = "ExportHasLocal";
  SymbolFlags2[SymbolFlags2["BlockScoped"] = 418] = "BlockScoped";
  SymbolFlags2[SymbolFlags2["PropertyOrAccessor"] = 98308] = "PropertyOrAccessor";
  SymbolFlags2[SymbolFlags2["ClassMember"] = 106500] = "ClassMember";
  SymbolFlags2[SymbolFlags2["ExportSupportsDefaultModifier"] = 112] = "ExportSupportsDefaultModifier";
  SymbolFlags2[SymbolFlags2["ExportDoesNotSupportDefaultModifier"] = -113] = "ExportDoesNotSupportDefaultModifier";
  SymbolFlags2[SymbolFlags2["LateBindingContainer"] = 6256] = "LateBindingContainer";
})(SymbolFlags || (SymbolFlags = {}));

// packages/typescript-hooks/node_modules/typescript/enums/symbolFormatFlags.js
var SymbolFormatFlags;
(function(SymbolFormatFlags2) {
  SymbolFormatFlags2[SymbolFormatFlags2["None"] = 0] = "None";
  SymbolFormatFlags2[SymbolFormatFlags2["WriteTypeParametersOrArguments"] = 1] = "WriteTypeParametersOrArguments";
  SymbolFormatFlags2[SymbolFormatFlags2["UseOnlyExternalAliasing"] = 2] = "UseOnlyExternalAliasing";
  SymbolFormatFlags2[SymbolFormatFlags2["AllowAnyNodeKind"] = 4] = "AllowAnyNodeKind";
  SymbolFormatFlags2[SymbolFormatFlags2["UseAliasDefinedOutsideCurrentScope"] = 8] = "UseAliasDefinedOutsideCurrentScope";
  SymbolFormatFlags2[SymbolFormatFlags2["WriteComputedProps"] = 16] = "WriteComputedProps";
  SymbolFormatFlags2[SymbolFormatFlags2["DoNotIncludeSymbolChain"] = 32] = "DoNotIncludeSymbolChain";
})(SymbolFormatFlags || (SymbolFormatFlags = {}));

// packages/typescript-hooks/node_modules/typescript/enums/symbolOwnerKind.js
var SymbolOwnerKind;
(function(SymbolOwnerKind2) {
  SymbolOwnerKind2[SymbolOwnerKind2["File"] = 0] = "File";
  SymbolOwnerKind2[SymbolOwnerKind2["Snapshot"] = 1] = "Snapshot";
})(SymbolOwnerKind || (SymbolOwnerKind = {}));

// packages/typescript-hooks/node_modules/typescript/enums/typeFlags.js
var TypeFlags;
(function(TypeFlags2) {
  TypeFlags2[TypeFlags2["None"] = 0] = "None";
  TypeFlags2[TypeFlags2["Any"] = 1] = "Any";
  TypeFlags2[TypeFlags2["Unknown"] = 2] = "Unknown";
  TypeFlags2[TypeFlags2["Undefined"] = 4] = "Undefined";
  TypeFlags2[TypeFlags2["Null"] = 8] = "Null";
  TypeFlags2[TypeFlags2["Void"] = 16] = "Void";
  TypeFlags2[TypeFlags2["String"] = 32] = "String";
  TypeFlags2[TypeFlags2["Number"] = 64] = "Number";
  TypeFlags2[TypeFlags2["BigInt"] = 128] = "BigInt";
  TypeFlags2[TypeFlags2["Boolean"] = 256] = "Boolean";
  TypeFlags2[TypeFlags2["ESSymbol"] = 512] = "ESSymbol";
  TypeFlags2[TypeFlags2["StringLiteral"] = 1024] = "StringLiteral";
  TypeFlags2[TypeFlags2["NumberLiteral"] = 2048] = "NumberLiteral";
  TypeFlags2[TypeFlags2["BigIntLiteral"] = 4096] = "BigIntLiteral";
  TypeFlags2[TypeFlags2["BooleanLiteral"] = 8192] = "BooleanLiteral";
  TypeFlags2[TypeFlags2["UniqueESSymbol"] = 16384] = "UniqueESSymbol";
  TypeFlags2[TypeFlags2["EnumLiteral"] = 32768] = "EnumLiteral";
  TypeFlags2[TypeFlags2["Enum"] = 65536] = "Enum";
  TypeFlags2[TypeFlags2["NonPrimitive"] = 131072] = "NonPrimitive";
  TypeFlags2[TypeFlags2["Never"] = 262144] = "Never";
  TypeFlags2[TypeFlags2["TypeParameter"] = 524288] = "TypeParameter";
  TypeFlags2[TypeFlags2["Object"] = 1048576] = "Object";
  TypeFlags2[TypeFlags2["Index"] = 2097152] = "Index";
  TypeFlags2[TypeFlags2["TemplateLiteral"] = 4194304] = "TemplateLiteral";
  TypeFlags2[TypeFlags2["StringMapping"] = 8388608] = "StringMapping";
  TypeFlags2[TypeFlags2["Substitution"] = 16777216] = "Substitution";
  TypeFlags2[TypeFlags2["IndexedAccess"] = 33554432] = "IndexedAccess";
  TypeFlags2[TypeFlags2["Conditional"] = 67108864] = "Conditional";
  TypeFlags2[TypeFlags2["Union"] = 134217728] = "Union";
  TypeFlags2[TypeFlags2["Intersection"] = 268435456] = "Intersection";
  TypeFlags2[TypeFlags2["Reserved1"] = 536870912] = "Reserved1";
  TypeFlags2[TypeFlags2["Reserved2"] = 1073741824] = "Reserved2";
  TypeFlags2[TypeFlags2["Reserved3"] = -2147483648] = "Reserved3";
  TypeFlags2[TypeFlags2["AnyOrUnknown"] = 3] = "AnyOrUnknown";
  TypeFlags2[TypeFlags2["Nullable"] = 12] = "Nullable";
  TypeFlags2[TypeFlags2["Literal"] = 15360] = "Literal";
  TypeFlags2[TypeFlags2["Unit"] = 97292] = "Unit";
  TypeFlags2[TypeFlags2["Freshable"] = 80896] = "Freshable";
  TypeFlags2[TypeFlags2["StringOrNumberLiteral"] = 3072] = "StringOrNumberLiteral";
  TypeFlags2[TypeFlags2["StringOrNumberLiteralOrUnique"] = 19456] = "StringOrNumberLiteralOrUnique";
  TypeFlags2[TypeFlags2["DefinitelyFalsy"] = 15388] = "DefinitelyFalsy";
  TypeFlags2[TypeFlags2["PossiblyFalsy"] = 15868] = "PossiblyFalsy";
  TypeFlags2[TypeFlags2["Intrinsic"] = 393983] = "Intrinsic";
  TypeFlags2[TypeFlags2["StringLike"] = 12583968] = "StringLike";
  TypeFlags2[TypeFlags2["NumberLike"] = 67648] = "NumberLike";
  TypeFlags2[TypeFlags2["BigIntLike"] = 4224] = "BigIntLike";
  TypeFlags2[TypeFlags2["BooleanLike"] = 8448] = "BooleanLike";
  TypeFlags2[TypeFlags2["EnumLike"] = 98304] = "EnumLike";
  TypeFlags2[TypeFlags2["ESSymbolLike"] = 16896] = "ESSymbolLike";
  TypeFlags2[TypeFlags2["VoidLike"] = 20] = "VoidLike";
  TypeFlags2[TypeFlags2["Primitive"] = 12713980] = "Primitive";
  TypeFlags2[TypeFlags2["DefinitelyNonNullable"] = 13893600] = "DefinitelyNonNullable";
  TypeFlags2[TypeFlags2["DisjointDomains"] = 12812284] = "DisjointDomains";
  TypeFlags2[TypeFlags2["UnionOrIntersection"] = 402653184] = "UnionOrIntersection";
  TypeFlags2[TypeFlags2["StructuredType"] = 403701760] = "StructuredType";
  TypeFlags2[TypeFlags2["TypeVariable"] = 34078720] = "TypeVariable";
  TypeFlags2[TypeFlags2["InstantiableNonPrimitive"] = 117964800] = "InstantiableNonPrimitive";
  TypeFlags2[TypeFlags2["InstantiablePrimitive"] = 14680064] = "InstantiablePrimitive";
  TypeFlags2[TypeFlags2["Instantiable"] = 132644864] = "Instantiable";
  TypeFlags2[TypeFlags2["StructuredOrInstantiable"] = 536346624] = "StructuredOrInstantiable";
  TypeFlags2[TypeFlags2["ObjectFlagsType"] = 403963917] = "ObjectFlagsType";
  TypeFlags2[TypeFlags2["Simplifiable"] = 102760448] = "Simplifiable";
  TypeFlags2[TypeFlags2["Singleton"] = 394239] = "Singleton";
  TypeFlags2[TypeFlags2["Narrowable"] = 536575971] = "Narrowable";
  TypeFlags2[TypeFlags2["IncludesMask"] = 416808959] = "IncludesMask";
  TypeFlags2[TypeFlags2["IncludesMissingType"] = 524288] = "IncludesMissingType";
  TypeFlags2[TypeFlags2["IncludesNonWideningType"] = 2097152] = "IncludesNonWideningType";
  TypeFlags2[TypeFlags2["IncludesWildcard"] = 33554432] = "IncludesWildcard";
  TypeFlags2[TypeFlags2["IncludesEmptyObject"] = 67108864] = "IncludesEmptyObject";
  TypeFlags2[TypeFlags2["IncludesInstantiable"] = 16777216] = "IncludesInstantiable";
  TypeFlags2[TypeFlags2["IncludesConstrainedTypeVariable"] = 536870912] = "IncludesConstrainedTypeVariable";
  TypeFlags2[TypeFlags2["IncludesError"] = 1073741824] = "IncludesError";
  TypeFlags2[TypeFlags2["NotPrimitiveUnion"] = 286523411] = "NotPrimitiveUnion";
})(TypeFlags || (TypeFlags = {}));

// packages/typescript-hooks/node_modules/typescript/enums/typeFormatFlags.js
var TypeFormatFlags;
(function(TypeFormatFlags2) {
  TypeFormatFlags2[TypeFormatFlags2["None"] = 0] = "None";
  TypeFormatFlags2[TypeFormatFlags2["NoTruncation"] = 1] = "NoTruncation";
  TypeFormatFlags2[TypeFormatFlags2["WriteArrayAsGenericType"] = 2] = "WriteArrayAsGenericType";
  TypeFormatFlags2[TypeFormatFlags2["GenerateNamesForShadowedTypeParams"] = 4] = "GenerateNamesForShadowedTypeParams";
  TypeFormatFlags2[TypeFormatFlags2["UseStructuralFallback"] = 8] = "UseStructuralFallback";
  TypeFormatFlags2[TypeFormatFlags2["WriteTypeArgumentsOfSignature"] = 32] = "WriteTypeArgumentsOfSignature";
  TypeFormatFlags2[TypeFormatFlags2["UseFullyQualifiedType"] = 64] = "UseFullyQualifiedType";
  TypeFormatFlags2[TypeFormatFlags2["SuppressAnyReturnType"] = 256] = "SuppressAnyReturnType";
  TypeFormatFlags2[TypeFormatFlags2["MultilineObjectLiterals"] = 1024] = "MultilineObjectLiterals";
  TypeFormatFlags2[TypeFormatFlags2["WriteClassExpressionAsTypeLiteral"] = 2048] = "WriteClassExpressionAsTypeLiteral";
  TypeFormatFlags2[TypeFormatFlags2["UseTypeOfFunction"] = 4096] = "UseTypeOfFunction";
  TypeFormatFlags2[TypeFormatFlags2["OmitParameterModifiers"] = 8192] = "OmitParameterModifiers";
  TypeFormatFlags2[TypeFormatFlags2["UseAliasDefinedOutsideCurrentScope"] = 16384] = "UseAliasDefinedOutsideCurrentScope";
  TypeFormatFlags2[TypeFormatFlags2["UseSingleQuotesForStringLiteralType"] = 268435456] = "UseSingleQuotesForStringLiteralType";
  TypeFormatFlags2[TypeFormatFlags2["NoTypeReduction"] = 536870912] = "NoTypeReduction";
  TypeFormatFlags2[TypeFormatFlags2["UseInstantiationExpressions"] = 1073741824] = "UseInstantiationExpressions";
  TypeFormatFlags2[TypeFormatFlags2["OmitThisParameter"] = 33554432] = "OmitThisParameter";
  TypeFormatFlags2[TypeFormatFlags2["WriteCallStyleSignature"] = 134217728] = "WriteCallStyleSignature";
  TypeFormatFlags2[TypeFormatFlags2["AllowUniqueESSymbolType"] = 1048576] = "AllowUniqueESSymbolType";
  TypeFormatFlags2[TypeFormatFlags2["AddUndefined"] = 131072] = "AddUndefined";
  TypeFormatFlags2[TypeFormatFlags2["WriteArrowStyleSignature"] = 262144] = "WriteArrowStyleSignature";
  TypeFormatFlags2[TypeFormatFlags2["InArrayType"] = 524288] = "InArrayType";
  TypeFormatFlags2[TypeFormatFlags2["InElementType"] = 2097152] = "InElementType";
  TypeFormatFlags2[TypeFormatFlags2["InFirstTypeArgument"] = 4194304] = "InFirstTypeArgument";
  TypeFormatFlags2[TypeFormatFlags2["InTypeAlias"] = 8388608] = "InTypeAlias";
  TypeFormatFlags2[TypeFormatFlags2["NodeBuilderFlagsMask"] = 1922071919] = "NodeBuilderFlagsMask";
})(TypeFormatFlags || (TypeFormatFlags = {}));

// packages/typescript-hooks/node_modules/typescript/enums/typePredicateKind.js
var TypePredicateKind;
(function(TypePredicateKind2) {
  TypePredicateKind2[TypePredicateKind2["This"] = 0] = "This";
  TypePredicateKind2[TypePredicateKind2["Identifier"] = 1] = "Identifier";
  TypePredicateKind2[TypePredicateKind2["AssertsThis"] = 2] = "AssertsThis";
  TypePredicateKind2[TypePredicateKind2["AssertsIdentifier"] = 3] = "AssertsIdentifier";
})(TypePredicateKind || (TypePredicateKind = {}));

// packages/typescript-hooks/node_modules/typescript/enums/diagnosticDirectivePolicy.js
var DiagnosticDirectivePolicy;
(function(DiagnosticDirectivePolicy2) {
  DiagnosticDirectivePolicy2[DiagnosticDirectivePolicy2["Ignore"] = 0] = "Ignore";
  DiagnosticDirectivePolicy2[DiagnosticDirectivePolicy2["Expect"] = 1] = "Expect";
})(DiagnosticDirectivePolicy || (DiagnosticDirectivePolicy = {}));

// packages/typescript-hooks/node_modules/typescript/enums/internalSymbolName.js
var InternalSymbolName;
(function(InternalSymbolName2) {
  InternalSymbolName2["Call"] = "__call";
  InternalSymbolName2["Constructor"] = "__constructor";
  InternalSymbolName2["New"] = "__new";
  InternalSymbolName2["Index"] = "__index";
  InternalSymbolName2["ExportStar"] = "__export";
  InternalSymbolName2["Global"] = "__global";
  InternalSymbolName2["Missing"] = "__missing";
  InternalSymbolName2["Type"] = "__type";
  InternalSymbolName2["Object"] = "__object";
  InternalSymbolName2["JSXAttributes"] = "__jsxAttributes";
  InternalSymbolName2["Class"] = "__class";
  InternalSymbolName2["Function"] = "__function";
  InternalSymbolName2["Computed"] = "__computed";
  InternalSymbolName2["AssignmentDeclaration"] = "__assignment";
  InternalSymbolName2["InstantiationExpression"] = "__instantiationExpression";
  InternalSymbolName2["ImportAttributes"] = "__importAttributes";
  InternalSymbolName2["ExportEquals"] = "export=";
  InternalSymbolName2["Default"] = "default";
  InternalSymbolName2["This"] = "this";
  InternalSymbolName2["ModuleExports"] = "module.exports";
})(InternalSymbolName || (InternalSymbolName = {}));

// packages/typescript-hooks/node_modules/typescript/enums/spanMapFeature.js
var SpanMapFeature;
(function(SpanMapFeature2) {
  SpanMapFeature2[SpanMapFeature2["Hover"] = 1] = "Hover";
  SpanMapFeature2[SpanMapFeature2["SignatureHelp"] = 2] = "SignatureHelp";
  SpanMapFeature2[SpanMapFeature2["Completion"] = 4] = "Completion";
  SpanMapFeature2[SpanMapFeature2["Definition"] = 8] = "Definition";
  SpanMapFeature2[SpanMapFeature2["TypeDefinition"] = 16] = "TypeDefinition";
  SpanMapFeature2[SpanMapFeature2["Implementation"] = 32] = "Implementation";
  SpanMapFeature2[SpanMapFeature2["References"] = 64] = "References";
  SpanMapFeature2[SpanMapFeature2["DocumentHighlights"] = 128] = "DocumentHighlights";
  SpanMapFeature2[SpanMapFeature2["Rename"] = 256] = "Rename";
  SpanMapFeature2[SpanMapFeature2["CallHierarchy"] = 512] = "CallHierarchy";
  SpanMapFeature2[SpanMapFeature2["CodeActions"] = 1024] = "CodeActions";
  SpanMapFeature2[SpanMapFeature2["Formatting"] = 2048] = "Formatting";
  SpanMapFeature2[SpanMapFeature2["InlayHints"] = 4096] = "InlayHints";
  SpanMapFeature2[SpanMapFeature2["SemanticTokens"] = 8192] = "SemanticTokens";
  SpanMapFeature2[SpanMapFeature2["FoldingRanges"] = 16384] = "FoldingRanges";
  SpanMapFeature2[SpanMapFeature2["SelectionRanges"] = 32768] = "SelectionRanges";
  SpanMapFeature2[SpanMapFeature2["LinkedEditing"] = 65536] = "LinkedEditing";
  SpanMapFeature2[SpanMapFeature2["AutoInsert"] = 131072] = "AutoInsert";
  SpanMapFeature2[SpanMapFeature2["DocumentSymbols"] = 262144] = "DocumentSymbols";
  SpanMapFeature2[SpanMapFeature2["CodeLens"] = 524288] = "CodeLens";
  SpanMapFeature2[SpanMapFeature2["None"] = 0] = "None";
  SpanMapFeature2[SpanMapFeature2["All"] = 1048575] = "All";
})(SpanMapFeature || (SpanMapFeature = {}));

// packages/typescript-hooks/node_modules/typescript/enums/spanMapFidelity.js
var SpanMapFidelity;
(function(SpanMapFidelity2) {
  SpanMapFidelity2[SpanMapFidelity2["Exact"] = 0] = "Exact";
  SpanMapFidelity2[SpanMapFidelity2["Atom"] = 1] = "Atom";
  SpanMapFidelity2[SpanMapFidelity2["Approximate"] = 2] = "Approximate";
  SpanMapFidelity2[SpanMapFidelity2["None"] = 3] = "None";
})(SpanMapFidelity || (SpanMapFidelity = {}));

// packages/typescript-hooks/node_modules/typescript/enums/spanMapKind.js
var SpanMapKind;
(function(SpanMapKind2) {
  SpanMapKind2[SpanMapKind2["Verbatim"] = 0] = "Verbatim";
  SpanMapKind2[SpanMapKind2["Atom"] = 1] = "Atom";
  SpanMapKind2[SpanMapKind2["Alias"] = 2] = "Alias";
})(SpanMapKind || (SpanMapKind = {}));

// packages/typescript-hooks/node_modules/typescript/dist/ast/astnav.js
var __addDisposableResource = function(env, value, async) {
  if (value !== null && value !== void 0) {
    if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
    var dispose, inner;
    if (async) {
      if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
      dispose = value[Symbol.asyncDispose];
    }
    if (dispose === void 0) {
      if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
      dispose = value[Symbol.dispose];
      if (async) inner = dispose;
    }
    if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
    if (inner) dispose = function() {
      try {
        inner.call(this);
      } catch (e) {
        return Promise.reject(e);
      }
    };
    env.stack.push({ value, dispose, async });
  } else if (async) {
    env.stack.push({ async: true });
  }
  return value;
};
var __disposeResources = /* @__PURE__ */ (function(SuppressedError2) {
  return function(env) {
    function fail2(e) {
      env.error = env.hasError ? new SuppressedError2(e, env.error, "An error was suppressed during disposal.") : e;
      env.hasError = true;
    }
    var r, s = 0;
    function next() {
      while (r = env.stack.pop()) {
        try {
          if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
          if (r.dispose) {
            var result = r.dispose.call(r.value);
            if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) {
              fail2(e);
              return next();
            });
          } else s |= 1;
        } catch (e) {
          fail2(e);
        }
      }
      if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
      if (env.hasError) throw env.error;
    }
    return next();
  };
})(typeof SuppressedError === "function" ? SuppressedError : function(error2, suppressed, message) {
  var e = new Error(message);
  return e.name = "SuppressedError", e.error = error2, e.suppressed = suppressed, e;
});
function getTokenPosOfNode(node, sourceFile, includeJSDoc) {
  if (nodeIsMissing(node)) {
    return node.pos;
  }
  if (isJSDocNodeKind(node.kind) || node.kind === SyntaxKind.JsxText) {
    return skipTrivia(
      sourceFile.text,
      node.pos,
      /*stopAfterLineBreak*/
      false,
      /*stopAtComments*/
      true
    );
  }
  if (includeJSDoc && node.jsDoc && node.jsDoc.length > 0) {
    return getTokenPosOfNode(
      node.jsDoc[0],
      sourceFile,
      /*includeJSDoc*/
      false
    );
  }
  return skipTrivia(
    sourceFile.text,
    node.pos,
    /*stopAfterLineBreak*/
    false,
    /*stopAtComments*/
    false,
    /*inJSDoc*/
    !!(node.flags & NodeFlags.JSDoc)
  );
}
function nodeIsMissing(node) {
  return node.pos === node.end && node.pos >= 0 && node.kind !== SyntaxKind.EndOfFile;
}
function shouldSkipChild(node) {
  return node.kind === SyntaxKind.JSDoc || node.kind === SyntaxKind.JSDocText || node.kind === SyntaxKind.JSDocTypeLiteral || node.kind === SyntaxKind.JSDocSignature || node.kind === SyntaxKind.JSDocLink || node.kind === SyntaxKind.JSDocLinkCode || node.kind === SyntaxKind.JSDocLinkPlain || isJSDocTag(node);
}
function isJSDocTag(node) {
  return node.kind >= SyntaxKind.FirstJSDocTagNode && node.kind <= SyntaxKind.LastJSDocTagNode;
}
var scannerPools = /* @__PURE__ */ new WeakMap();
function acquireScanner(sourceFile) {
  let pool = scannerPools.get(sourceFile);
  if (pool === void 0) {
    pool = [];
    scannerPools.set(sourceFile, pool);
  }
  const lease = pool.pop();
  if (lease === void 0) {
    return createPooledScanner(sourceFile, pool);
  }
  lease.scanner.setText(sourceFile.text);
  lease.scanner.setLanguageVariant(sourceFile.languageVariant);
  return lease;
}
function createPooledScanner(sourceFile, pool) {
  return {
    scanner: createScanner(
      /*skipTrivia*/
      true,
      sourceFile.languageVariant,
      sourceFile.text
    ),
    [Symbol.dispose]() {
      this.scanner.clearCommentDirectives();
      this.scanner.resetTokenState(0);
      pool.push(this);
    }
  };
}
function getOrCreateToken(sourceFile, kind, pos, end, parent, _flags) {
  const key = `${pos}_${end}`;
  if (!sourceFile.tokenCache) {
    sourceFile.tokenCache = /* @__PURE__ */ new Map();
  }
  const existing = sourceFile.tokenCache.get(key);
  if (existing !== void 0) {
    return existing;
  }
  const token = createToken(kind);
  token.pos = pos;
  token.end = end;
  token.parent = parent;
  sourceFile.tokenCache.set(key, token);
  return token;
}
var emptyArray = [];
function assertHasRealPosition(node) {
  if (node.pos < 0 || node.end < 0) {
    throw new Error("Node without a real position cannot be scanned and thus has no token nodes - use forEachChild and collect the result if that's fine");
  }
}
function getChildren(node, sourceFile = node.getSourceFile()) {
  if (node.kind === SyntaxKind.SyntaxList) {
    return node.children;
  }
  if (isTokenKind(node.kind)) {
    if (node.kind !== SyntaxKind.EndOfFile) {
      return emptyArray;
    }
  } else {
    assertHasRealPosition(node);
  }
  const cache = sourceFile.childrenCache ??= /* @__PURE__ */ new Map();
  const cached = cache.get(node);
  if (cached !== void 0) {
    return cached;
  }
  const children = node.kind === SyntaxKind.EndOfFile ? node.jsDoc ?? emptyArray : createChildren(node, sourceFile);
  cache.set(node, children);
  return children;
}
function createChildren(node, sourceFile) {
  const env_2 = { stack: [], error: void 0, hasError: false };
  try {
    const children = [];
    if (shouldSkipChild(node)) {
      node.forEachChild((child) => void children.push(child));
      return children;
    }
    const lease = __addDisposableResource(env_2, acquireScanner(sourceFile), false);
    const { scanner } = lease;
    let pos = node.pos;
    const processNode = (child) => {
      if (child.flags & NodeFlags.Reparsed) {
        return;
      }
      addSyntheticNodes(children, pos, child.pos, node, sourceFile, scanner);
      children.push(child);
      pos = child.end;
    };
    const processNodes = (nodes) => {
      if (nodes.length > 0 && !nodes.some((child) => !(child.flags & NodeFlags.Reparsed))) {
        return;
      }
      addSyntheticNodes(children, pos, nodes.pos, node, sourceFile, scanner);
      children.push(createSyntaxListNode(nodes, node, sourceFile, scanner));
      pos = nodes.end;
    };
    if (node.jsDoc) {
      for (const jsDoc of node.jsDoc) {
        processNode(jsDoc);
      }
    }
    pos = node.pos;
    node.forEachChild(processNode, processNodes);
    addSyntheticNodes(children, pos, node.end, node, sourceFile, scanner);
    return children;
  } catch (e_2) {
    env_2.error = e_2;
    env_2.hasError = true;
  } finally {
    __disposeResources(env_2);
  }
}
function addSyntheticNodes(children, pos, end, parent, sourceFile, scanner) {
  if (pos >= end) {
    return;
  }
  scanner.resetTokenState(pos);
  scanner.scan();
  while (pos < end) {
    const token = scanner.getToken();
    const tokenEnd = scanner.getTokenEnd();
    if (tokenEnd <= end) {
      if (token !== SyntaxKind.Identifier) {
        children.push(getOrCreateToken(sourceFile, token, pos, tokenEnd, parent, scanner.getTokenFlags()));
      }
    }
    pos = tokenEnd;
    if (token === SyntaxKind.EndOfFile) {
      break;
    }
    scanner.scan();
  }
}
function createSyntaxListNode(nodes, parent, sourceFile, scanner) {
  const listChildren = [];
  let pos = nodes.pos;
  for (const child of nodes) {
    if (child.flags & NodeFlags.Reparsed) {
      continue;
    }
    addSyntheticNodes(listChildren, pos, child.pos, parent, sourceFile, scanner);
    listChildren.push(child);
    pos = child.end;
  }
  addSyntheticNodes(listChildren, pos, nodes.end, parent, sourceFile, scanner);
  const list = createSyntaxList(listChildren);
  list.pos = nodes.pos;
  list.end = nodes.end;
  list.parent = parent;
  return list;
}
function getFirstToken(node, sourceFile = node.getSourceFile()) {
  if (isTokenKind(node.kind)) {
    return void 0;
  }
  assertHasRealPosition(node);
  const children = getChildren(node, sourceFile);
  const child = children.find((kid) => kid.kind < SyntaxKind.FirstJSDocNode || kid.kind > SyntaxKind.LastJSDocNode);
  if (child === void 0) {
    return void 0;
  }
  return child.kind < SyntaxKind.FirstNode ? child : getFirstToken(child, sourceFile);
}
function getLastToken(node, sourceFile = node.getSourceFile()) {
  if (isTokenKind(node.kind)) {
    return void 0;
  }
  assertHasRealPosition(node);
  const children = getChildren(node, sourceFile);
  const child = children.length ? children[children.length - 1] : void 0;
  if (child === void 0) {
    return void 0;
  }
  return child.kind < SyntaxKind.FirstNode ? child : getLastToken(child, sourceFile);
}

// packages/typescript-hooks/node_modules/typescript/dist/ast/visitor.generated.js
function visitNode(node, visitor, test) {
  if (node === void 0)
    return void 0;
  const visited = visitor(node);
  if (visited !== void 0 && test !== void 0 && !test(visited)) {
    throw new Error("Visited node failed test assertion.");
  }
  return visited;
}
function visitNodes(nodes, visitor) {
  if (nodes === void 0)
    return void 0;
  const updated = visitNodesArray(nodes, visitor);
  if (updated === nodes) {
    return nodes;
  }
  return createNodeArray(updated, nodes.pos, nodes.end);
}
function visitNodesArray(nodes, visitor) {
  if (nodes === void 0)
    return void 0;
  let updated;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const visited = visitor(node);
    if (updated) {
      if (visited)
        updated.push(visited);
    } else if (visited !== node) {
      updated = [];
      for (let j = 0; j < i; j++)
        updated.push(nodes[j]);
      if (visited)
        updated.push(visited);
    }
  }
  return updated ?? nodes;
}
var visitEachChildTable = {
  [SyntaxKind.QualifiedName]: (node, visitor) => {
    const _left = visitNode(node.left, visitor, isEntityName);
    const _right = visitNode(node.right, visitor, isMemberName);
    return updateQualifiedName(node, _left, _right);
  },
  [SyntaxKind.ComputedPropertyName]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateComputedPropertyName(node, _expression);
  },
  [SyntaxKind.Decorator]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isLeftHandSideExpression);
    return updateDecorator(node, _expression);
  },
  [SyntaxKind.IfStatement]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    const _thenStatement = visitNode(node.thenStatement, visitor, isStatement);
    const _elseStatement = visitNode(node.elseStatement, visitor, isStatement);
    return updateIfStatement(node, _expression, _thenStatement, _elseStatement);
  },
  [SyntaxKind.DoStatement]: (node, visitor) => {
    const _statement = visitNode(node.statement, visitor, isStatement);
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateDoStatement(node, _statement, _expression);
  },
  [SyntaxKind.WhileStatement]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    const _statement = visitNode(node.statement, visitor, isStatement);
    return updateWhileStatement(node, _expression, _statement);
  },
  [SyntaxKind.ForStatement]: (node, visitor) => {
    const _initializer = visitNode(node.initializer, visitor, isForInitializer);
    const _condition = visitNode(node.condition, visitor, isExpression);
    const _incrementor = visitNode(node.incrementor, visitor, isExpression);
    const _statement = visitNode(node.statement, visitor, isStatement);
    return updateForStatement(node, _initializer, _condition, _incrementor, _statement);
  },
  [SyntaxKind.BreakStatement]: (node, visitor) => {
    const _label = visitNode(node.label, visitor, isIdentifier);
    return updateBreakStatement(node, _label);
  },
  [SyntaxKind.ContinueStatement]: (node, visitor) => {
    const _label = visitNode(node.label, visitor, isIdentifier);
    return updateContinueStatement(node, _label);
  },
  [SyntaxKind.ReturnStatement]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateReturnStatement(node, _expression);
  },
  [SyntaxKind.WithStatement]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    const _statement = visitNode(node.statement, visitor, isStatement);
    return updateWithStatement(node, _expression, _statement);
  },
  [SyntaxKind.SwitchStatement]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    const _caseBlock = visitNode(node.caseBlock, visitor, isCaseBlock);
    return updateSwitchStatement(node, _expression, _caseBlock);
  },
  [SyntaxKind.CaseBlock]: (node, visitor) => {
    const _clauses = visitNodes(node.clauses, visitor);
    return updateCaseBlock(node, _clauses);
  },
  [SyntaxKind.CaseClause]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    const _statements = visitNodes(node.statements, visitor);
    return updateCaseClause(node, _expression, _statements);
  },
  [SyntaxKind.DefaultClause]: (node, visitor) => {
    const _statements = visitNodes(node.statements, visitor);
    return updateDefaultClause(node, _statements);
  },
  [SyntaxKind.ThrowStatement]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateThrowStatement(node, _expression);
  },
  [SyntaxKind.TryStatement]: (node, visitor) => {
    const _tryBlock = visitNode(node.tryBlock, visitor, isBlock);
    const _catchClause = visitNode(node.catchClause, visitor, isCatchClause);
    const _finallyBlock = visitNode(node.finallyBlock, visitor, isBlock);
    return updateTryStatement(node, _tryBlock, _catchClause, _finallyBlock);
  },
  [SyntaxKind.CatchClause]: (node, visitor) => {
    const _variableDeclaration = visitNode(node.variableDeclaration, visitor, isVariableDeclaration);
    const _block = visitNode(node.block, visitor, isBlock);
    return updateCatchClause(node, _variableDeclaration, _block);
  },
  [SyntaxKind.LabeledStatement]: (node, visitor) => {
    const _label = visitNode(node.label, visitor, isIdentifier);
    const _statement = visitNode(node.statement, visitor, isStatement);
    return updateLabeledStatement(node, _label, _statement);
  },
  [SyntaxKind.ExpressionStatement]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateExpressionStatement(node, _expression);
  },
  [SyntaxKind.Block]: (node, visitor) => {
    const _statements = visitNodes(node.statements, visitor);
    return updateBlock(node, _statements);
  },
  [SyntaxKind.VariableStatement]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _declarationList = visitNode(node.declarationList, visitor, isVariableDeclarationList);
    return updateVariableStatement(node, _modifiers, _declarationList);
  },
  [SyntaxKind.VariableDeclaration]: (node, visitor) => {
    const _name = visitNode(node.name, visitor, isBindingName);
    const _exclamationToken = visitNode(node.exclamationToken, visitor, isExclamationToken);
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _initializer = visitNode(node.initializer, visitor, isExpression);
    return updateVariableDeclaration(node, _name, _exclamationToken, _type, _initializer);
  },
  [SyntaxKind.VariableDeclarationList]: (node, visitor) => {
    const _declarations = visitNodes(node.declarations, visitor);
    return updateVariableDeclarationList(node, _declarations);
  },
  [SyntaxKind.Parameter]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _dotDotDotToken = visitNode(node.dotDotDotToken, visitor, isDotDotDotToken);
    const _name = visitNode(node.name, visitor, isBindingName);
    const _questionToken = visitNode(node.questionToken, visitor, isQuestionToken);
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _initializer = visitNode(node.initializer, visitor, isExpression);
    return updateParameterDeclaration(node, _modifiers, _dotDotDotToken, _name, _questionToken, _type, _initializer);
  },
  [SyntaxKind.BindingElement]: (node, visitor) => {
    const _dotDotDotToken = visitNode(node.dotDotDotToken, visitor, isDotDotDotToken);
    const _propertyName = visitNode(node.propertyName, visitor, isPropertyName);
    const _name = visitNode(node.name, visitor, isBindingName);
    const _initializer = visitNode(node.initializer, visitor, isExpression);
    return updateBindingElement(node, _dotDotDotToken, _propertyName, _name, _initializer);
  },
  [SyntaxKind.MissingDeclaration]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    return updateMissingDeclaration(node, _modifiers);
  },
  [SyntaxKind.FunctionDeclaration]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _asteriskToken = visitNode(node.asteriskToken, visitor, isAsteriskToken);
    const _name = visitNode(node.name, visitor, isIdentifier);
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _parameters = visitNodes(node.parameters, visitor);
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _body = visitNode(node.body, visitor, isFunctionBody);
    return updateFunctionDeclaration(node, _modifiers, _asteriskToken, _name, _typeParameters, _parameters, _type, _body);
  },
  [SyntaxKind.ClassDeclaration]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _name = visitNode(node.name, visitor, isIdentifier);
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _heritageClauses = visitNodes(node.heritageClauses, visitor);
    const _members = visitNodes(node.members, visitor);
    return updateClassDeclaration(node, _modifiers, _name, _typeParameters, _heritageClauses, _members);
  },
  [SyntaxKind.ClassExpression]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _name = visitNode(node.name, visitor, isIdentifier);
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _heritageClauses = visitNodes(node.heritageClauses, visitor);
    const _members = visitNodes(node.members, visitor);
    return updateClassExpression(node, _modifiers, _name, _typeParameters, _heritageClauses, _members);
  },
  [SyntaxKind.HeritageClause]: (node, visitor) => {
    const _types = visitNodes(node.types, visitor);
    return updateHeritageClause(node, _types);
  },
  [SyntaxKind.InterfaceDeclaration]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _name = visitNode(node.name, visitor, isIdentifier);
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _heritageClauses = visitNodes(node.heritageClauses, visitor);
    const _members = visitNodes(node.members, visitor);
    return updateInterfaceDeclaration(node, _modifiers, _name, _typeParameters, _heritageClauses, _members);
  },
  [SyntaxKind.TypeAliasDeclaration]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _name = visitNode(node.name, visitor, isIdentifier);
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateTypeAliasDeclaration(node, _modifiers, _name, _typeParameters, _type);
  },
  [SyntaxKind.EnumMember]: (node, visitor) => {
    const _name = visitNode(node.name, visitor, isPropertyName);
    const _initializer = visitNode(node.initializer, visitor, isExpression);
    return updateEnumMember(node, _name, _initializer);
  },
  [SyntaxKind.EnumDeclaration]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _name = visitNode(node.name, visitor, isIdentifier);
    const _members = visitNodes(node.members, visitor);
    return updateEnumDeclaration(node, _modifiers, _name, _members);
  },
  [SyntaxKind.ModuleBlock]: (node, visitor) => {
    const _statements = visitNodes(node.statements, visitor);
    return updateModuleBlock(node, _statements);
  },
  [SyntaxKind.ImportDeclaration]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _importClause = visitNode(node.importClause, visitor, isImportClause);
    const _moduleSpecifier = visitNode(node.moduleSpecifier, visitor, isExpression);
    const _attributes = visitNode(node.attributes, visitor, isImportAttributes);
    return updateImportDeclaration(node, _modifiers, _importClause, _moduleSpecifier, _attributes);
  },
  [SyntaxKind.ExternalModuleReference]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateExternalModuleReference(node, _expression);
  },
  [SyntaxKind.NamespaceImport]: (node, visitor) => {
    const _name = visitNode(node.name, visitor, isIdentifier);
    return updateNamespaceImport(node, _name);
  },
  [SyntaxKind.NamedImports]: (node, visitor) => {
    const _elements = visitNodes(node.elements, visitor);
    return updateNamedImports(node, _elements);
  },
  [SyntaxKind.ExportAssignment]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateExportAssignment(node, _modifiers, _type, _expression);
  },
  [SyntaxKind.NamespaceExportDeclaration]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _name = visitNode(node.name, visitor, isIdentifier);
    return updateNamespaceExportDeclaration(node, _modifiers, _name);
  },
  [SyntaxKind.NamespaceExport]: (node, visitor) => {
    const _name = visitNode(node.name, visitor, isModuleExportName);
    return updateNamespaceExport(node, _name);
  },
  [SyntaxKind.NamedExports]: (node, visitor) => {
    const _elements = visitNodes(node.elements, visitor);
    return updateNamedExports(node, _elements);
  },
  [SyntaxKind.ExportSpecifier]: (node, visitor) => {
    const _propertyName = visitNode(node.propertyName, visitor, isModuleExportName);
    const _name = visitNode(node.name, visitor, isModuleExportName);
    return updateExportSpecifier(node, _propertyName, _name);
  },
  [SyntaxKind.CallSignature]: (node, visitor) => {
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _parameters = visitNodes(node.parameters, visitor);
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateCallSignatureDeclaration(node, _typeParameters, _parameters, _type);
  },
  [SyntaxKind.ConstructSignature]: (node, visitor) => {
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _parameters = visitNodes(node.parameters, visitor);
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateConstructSignatureDeclaration(node, _typeParameters, _parameters, _type);
  },
  [SyntaxKind.Constructor]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _parameters = visitNodes(node.parameters, visitor);
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _body = visitNode(node.body, visitor, isFunctionBody);
    return updateConstructorDeclaration(node, _modifiers, _typeParameters, _parameters, _type, _body);
  },
  [SyntaxKind.GetAccessor]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _name = visitNode(node.name, visitor, isPropertyName);
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _parameters = visitNodes(node.parameters, visitor);
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _body = visitNode(node.body, visitor, isFunctionBody);
    return updateGetAccessorDeclaration(node, _modifiers, _name, _typeParameters, _parameters, _type, _body);
  },
  [SyntaxKind.SetAccessor]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _name = visitNode(node.name, visitor, isPropertyName);
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _parameters = visitNodes(node.parameters, visitor);
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _body = visitNode(node.body, visitor, isFunctionBody);
    return updateSetAccessorDeclaration(node, _modifiers, _name, _typeParameters, _parameters, _type, _body);
  },
  [SyntaxKind.IndexSignature]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _parameters = visitNodes(node.parameters, visitor);
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateIndexSignatureDeclaration(node, _modifiers, _parameters, _type);
  },
  [SyntaxKind.MethodSignature]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _name = visitNode(node.name, visitor, isPropertyName);
    const _postfixToken = visitNode(node.postfixToken, visitor, isQuestionOrExclamationToken);
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _parameters = visitNodes(node.parameters, visitor);
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateMethodSignatureDeclaration(node, _modifiers, _name, _postfixToken, _typeParameters, _parameters, _type);
  },
  [SyntaxKind.MethodDeclaration]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _asteriskToken = visitNode(node.asteriskToken, visitor, isAsteriskToken);
    const _name = visitNode(node.name, visitor, isPropertyName);
    const _postfixToken = visitNode(node.postfixToken, visitor, isQuestionOrExclamationToken);
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _parameters = visitNodes(node.parameters, visitor);
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _body = visitNode(node.body, visitor, isFunctionBody);
    return updateMethodDeclaration(node, _modifiers, _asteriskToken, _name, _postfixToken, _typeParameters, _parameters, _type, _body);
  },
  [SyntaxKind.PropertySignature]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _name = visitNode(node.name, visitor, isPropertyName);
    const _postfixToken = visitNode(node.postfixToken, visitor, isQuestionOrExclamationToken);
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _initializer = visitNode(node.initializer, visitor, isExpression);
    return updatePropertySignatureDeclaration(node, _modifiers, _name, _postfixToken, _type, _initializer);
  },
  [SyntaxKind.PropertyDeclaration]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _name = visitNode(node.name, visitor, isPropertyName);
    const _postfixToken = visitNode(node.postfixToken, visitor, isQuestionOrExclamationToken);
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _initializer = visitNode(node.initializer, visitor, isExpression);
    return updatePropertyDeclaration(node, _modifiers, _name, _postfixToken, _type, _initializer);
  },
  [SyntaxKind.ClassStaticBlockDeclaration]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _body = visitNode(node.body, visitor, isBlock);
    return updateClassStaticBlockDeclaration(node, _modifiers, _body);
  },
  [SyntaxKind.BinaryExpression]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _left = visitNode(node.left, visitor, isExpression);
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _operatorToken = visitNode(node.operatorToken, visitor, isBinaryOperatorToken);
    const _right = visitNode(node.right, visitor, isExpression);
    return updateBinaryExpression(node, _modifiers, _left, _type, _operatorToken, _right);
  },
  [SyntaxKind.PrefixUnaryExpression]: (node, visitor) => {
    const _operand = visitNode(node.operand, visitor, isExpression);
    return updatePrefixUnaryExpression(node, _operand);
  },
  [SyntaxKind.PostfixUnaryExpression]: (node, visitor) => {
    const _operand = visitNode(node.operand, visitor, isExpression);
    return updatePostfixUnaryExpression(node, _operand);
  },
  [SyntaxKind.YieldExpression]: (node, visitor) => {
    const _asteriskToken = visitNode(node.asteriskToken, visitor, isAsteriskToken);
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateYieldExpression(node, _asteriskToken, _expression);
  },
  [SyntaxKind.ArrowFunction]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _parameters = visitNodes(node.parameters, visitor);
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _equalsGreaterThanToken = visitNode(node.equalsGreaterThanToken, visitor, isEqualsGreaterThanToken);
    const _body = visitNode(node.body, visitor, isConciseBody);
    return updateArrowFunction(node, _modifiers, _typeParameters, _parameters, _type, _equalsGreaterThanToken, _body);
  },
  [SyntaxKind.FunctionExpression]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _asteriskToken = visitNode(node.asteriskToken, visitor, isAsteriskToken);
    const _name = visitNode(node.name, visitor, isIdentifier);
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _parameters = visitNodes(node.parameters, visitor);
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _body = visitNode(node.body, visitor, isFunctionBody);
    return updateFunctionExpression(node, _modifiers, _asteriskToken, _name, _typeParameters, _parameters, _type, _body);
  },
  [SyntaxKind.AsExpression]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateAsExpression(node, _expression, _type);
  },
  [SyntaxKind.SatisfiesExpression]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateSatisfiesExpression(node, _expression, _type);
  },
  [SyntaxKind.ConditionalExpression]: (node, visitor) => {
    const _condition = visitNode(node.condition, visitor, isExpression);
    const _questionToken = visitNode(node.questionToken, visitor, isQuestionToken);
    const _whenTrue = visitNode(node.whenTrue, visitor, isExpression);
    const _colonToken = visitNode(node.colonToken, visitor, isColonToken);
    const _whenFalse = visitNode(node.whenFalse, visitor, isExpression);
    return updateConditionalExpression(node, _condition, _questionToken, _whenTrue, _colonToken, _whenFalse);
  },
  [SyntaxKind.PropertyAccessExpression]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    const _questionDotToken = visitNode(node.questionDotToken, visitor, isQuestionDotToken);
    const _name = visitNode(node.name, visitor, isMemberName);
    return updatePropertyAccessExpression(node, _expression, _questionDotToken, _name);
  },
  [SyntaxKind.ElementAccessExpression]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    const _questionDotToken = visitNode(node.questionDotToken, visitor, isQuestionDotToken);
    const _argumentExpression = visitNode(node.argumentExpression, visitor, isExpression);
    return updateElementAccessExpression(node, _expression, _questionDotToken, _argumentExpression);
  },
  [SyntaxKind.CallExpression]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    const _questionDotToken = visitNode(node.questionDotToken, visitor, isQuestionDotToken);
    const _typeArguments = visitNodes(node.typeArguments, visitor);
    const _arguments = visitNodes(node.arguments, visitor);
    return updateCallExpression(node, _expression, _questionDotToken, _typeArguments, _arguments);
  },
  [SyntaxKind.NewExpression]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    const _typeArguments = visitNodes(node.typeArguments, visitor);
    const _arguments = visitNodes(node.arguments, visitor);
    return updateNewExpression(node, _expression, _typeArguments, _arguments);
  },
  [SyntaxKind.MetaProperty]: (node, visitor) => {
    const _name = visitNode(node.name, visitor, isIdentifier);
    return updateMetaProperty(node, _name);
  },
  [SyntaxKind.NonNullExpression]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateNonNullExpression(node, _expression);
  },
  [SyntaxKind.SpreadElement]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateSpreadElement(node, _expression);
  },
  [SyntaxKind.TemplateExpression]: (node, visitor) => {
    const _head = visitNode(node.head, visitor, isTemplateHead);
    const _templateSpans = visitNodes(node.templateSpans, visitor);
    return updateTemplateExpression(node, _head, _templateSpans);
  },
  [SyntaxKind.TemplateSpan]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    const _literal = visitNode(node.literal, visitor, isTemplateMiddleOrTail);
    return updateTemplateSpan(node, _expression, _literal);
  },
  [SyntaxKind.TaggedTemplateExpression]: (node, visitor) => {
    const _tag = visitNode(node.tag, visitor, isExpression);
    const _questionDotToken = visitNode(node.questionDotToken, visitor, isQuestionDotToken);
    const _typeArguments = visitNodes(node.typeArguments, visitor);
    const _template = visitNode(node.template, visitor, isTemplateLiteral);
    return updateTaggedTemplateExpression(node, _tag, _questionDotToken, _typeArguments, _template);
  },
  [SyntaxKind.ParenthesizedExpression]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateParenthesizedExpression(node, _expression);
  },
  [SyntaxKind.ArrayLiteralExpression]: (node, visitor) => {
    const _elements = visitNodes(node.elements, visitor);
    return updateArrayLiteralExpression(node, _elements);
  },
  [SyntaxKind.ObjectLiteralExpression]: (node, visitor) => {
    const _properties = visitNodes(node.properties, visitor);
    return updateObjectLiteralExpression(node, _properties);
  },
  [SyntaxKind.SpreadAssignment]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateSpreadAssignment(node, _expression);
  },
  [SyntaxKind.PropertyAssignment]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _name = visitNode(node.name, visitor, isPropertyName);
    const _postfixToken = visitNode(node.postfixToken, visitor, isQuestionOrExclamationToken);
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _initializer = visitNode(node.initializer, visitor, isExpression);
    return updatePropertyAssignment(node, _modifiers, _name, _postfixToken, _type, _initializer);
  },
  [SyntaxKind.ShorthandPropertyAssignment]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _name = visitNode(node.name, visitor, isPropertyName);
    const _postfixToken = visitNode(node.postfixToken, visitor, isQuestionOrExclamationToken);
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _equalsToken = visitNode(node.equalsToken, visitor, isEqualsToken);
    const _objectAssignmentInitializer = visitNode(node.objectAssignmentInitializer, visitor, isExpression);
    return updateShorthandPropertyAssignment(node, _modifiers, _name, _postfixToken, _type, _equalsToken, _objectAssignmentInitializer);
  },
  [SyntaxKind.DeleteExpression]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateDeleteExpression(node, _expression);
  },
  [SyntaxKind.TypeOfExpression]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateTypeOfExpression(node, _expression);
  },
  [SyntaxKind.VoidExpression]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateVoidExpression(node, _expression);
  },
  [SyntaxKind.AwaitExpression]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateAwaitExpression(node, _expression);
  },
  [SyntaxKind.TypeAssertionExpression]: (node, visitor) => {
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateTypeAssertion(node, _type, _expression);
  },
  [SyntaxKind.UnionType]: (node, visitor) => {
    const _types = visitNodes(node.types, visitor);
    return updateUnionTypeNode(node, _types);
  },
  [SyntaxKind.IntersectionType]: (node, visitor) => {
    const _types = visitNodes(node.types, visitor);
    return updateIntersectionTypeNode(node, _types);
  },
  [SyntaxKind.ConditionalType]: (node, visitor) => {
    const _checkType = visitNode(node.checkType, visitor, isTypeNode);
    const _extendsType = visitNode(node.extendsType, visitor, isTypeNode);
    const _trueType = visitNode(node.trueType, visitor, isTypeNode);
    const _falseType = visitNode(node.falseType, visitor, isTypeNode);
    return updateConditionalTypeNode(node, _checkType, _extendsType, _trueType, _falseType);
  },
  [SyntaxKind.TypeOperator]: (node, visitor) => {
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateTypeOperatorNode(node, _type);
  },
  [SyntaxKind.InferType]: (node, visitor) => {
    const _typeParameter = visitNode(node.typeParameter, visitor, isTypeParameterDeclaration);
    return updateInferTypeNode(node, _typeParameter);
  },
  [SyntaxKind.ArrayType]: (node, visitor) => {
    const _elementType = visitNode(node.elementType, visitor, isTypeNode);
    return updateArrayTypeNode(node, _elementType);
  },
  [SyntaxKind.IndexedAccessType]: (node, visitor) => {
    const _objectType = visitNode(node.objectType, visitor, isTypeNode);
    const _indexType = visitNode(node.indexType, visitor, isTypeNode);
    return updateIndexedAccessTypeNode(node, _objectType, _indexType);
  },
  [SyntaxKind.TypeReference]: (node, visitor) => {
    const _typeName = visitNode(node.typeName, visitor, isEntityName);
    const _typeArguments = visitNodes(node.typeArguments, visitor);
    return updateTypeReferenceNode(node, _typeName, _typeArguments);
  },
  [SyntaxKind.ExpressionWithTypeArguments]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    const _typeArguments = visitNodes(node.typeArguments, visitor);
    return updateExpressionWithTypeArguments(node, _expression, _typeArguments);
  },
  [SyntaxKind.LiteralType]: (node, visitor) => {
    const _literal = visitNode(node.literal, visitor);
    return updateLiteralTypeNode(node, _literal);
  },
  [SyntaxKind.TypePredicate]: (node, visitor) => {
    const _assertsModifier = visitNode(node.assertsModifier, visitor, isAssertsKeyword);
    const _parameterName = visitNode(node.parameterName, visitor, isTypePredicateParameterName);
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateTypePredicateNode(node, _assertsModifier, _parameterName, _type);
  },
  [SyntaxKind.ImportAttribute]: (node, visitor) => {
    const _name = visitNode(node.name, visitor, isImportAttributeName);
    const _value = visitNode(node.value, visitor, isExpression);
    return updateImportAttribute(node, _name, _value);
  },
  [SyntaxKind.ImportAttributes]: (node, visitor) => {
    const _attributes = visitNodes(node.attributes, visitor);
    return updateImportAttributes(node, _attributes);
  },
  [SyntaxKind.TypeQuery]: (node, visitor) => {
    const _exprName = visitNode(node.exprName, visitor, isEntityName);
    const _typeArguments = visitNodes(node.typeArguments, visitor);
    return updateTypeQueryNode(node, _exprName, _typeArguments);
  },
  [SyntaxKind.MappedType]: (node, visitor) => {
    const _readonlyToken = visitNode(node.readonlyToken, visitor, isReadonlyKeywordOrPlusOrMinusToken);
    const _typeParameter = visitNode(node.typeParameter, visitor, isTypeParameterDeclaration);
    const _nameType = visitNode(node.nameType, visitor, isTypeNode);
    const _questionToken = visitNode(node.questionToken, visitor, isQuestionOrPlusOrMinusToken);
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _members = visitNodes(node.members, visitor);
    return updateMappedTypeNode(node, _readonlyToken, _typeParameter, _nameType, _questionToken, _type, _members);
  },
  [SyntaxKind.TypeLiteral]: (node, visitor) => {
    const _members = visitNodes(node.members, visitor);
    return updateTypeLiteralNode(node, _members);
  },
  [SyntaxKind.TupleType]: (node, visitor) => {
    const _elements = visitNodes(node.elements, visitor);
    return updateTupleTypeNode(node, _elements);
  },
  [SyntaxKind.NamedTupleMember]: (node, visitor) => {
    const _dotDotDotToken = visitNode(node.dotDotDotToken, visitor, isDotDotDotToken);
    const _name = visitNode(node.name, visitor, isIdentifier);
    const _questionToken = visitNode(node.questionToken, visitor, isQuestionToken);
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateNamedTupleMember(node, _dotDotDotToken, _name, _questionToken, _type);
  },
  [SyntaxKind.OptionalType]: (node, visitor) => {
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateOptionalTypeNode(node, _type);
  },
  [SyntaxKind.RestType]: (node, visitor) => {
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateRestTypeNode(node, _type);
  },
  [SyntaxKind.ParenthesizedType]: (node, visitor) => {
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateParenthesizedTypeNode(node, _type);
  },
  [SyntaxKind.FunctionType]: (node, visitor) => {
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _parameters = visitNodes(node.parameters, visitor);
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateFunctionTypeNode(node, _typeParameters, _parameters, _type);
  },
  [SyntaxKind.ConstructorType]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _parameters = visitNodes(node.parameters, visitor);
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateConstructorTypeNode(node, _modifiers, _typeParameters, _parameters, _type);
  },
  [SyntaxKind.TemplateLiteralType]: (node, visitor) => {
    const _head = visitNode(node.head, visitor, isTemplateHead);
    const _templateSpans = visitNodes(node.templateSpans, visitor);
    return updateTemplateLiteralTypeNode(node, _head, _templateSpans);
  },
  [SyntaxKind.TemplateLiteralTypeSpan]: (node, visitor) => {
    const _type = visitNode(node.type, visitor, isTypeNode);
    const _literal = visitNode(node.literal, visitor, isTemplateMiddleOrTail);
    return updateTemplateLiteralTypeSpan(node, _type, _literal);
  },
  [SyntaxKind.SyntheticExpression]: (node, visitor) => {
    const _tupleNameSource = visitNode(node.tupleNameSource, visitor);
    return updateSyntheticExpression(node, _tupleNameSource);
  },
  [SyntaxKind.PartiallyEmittedExpression]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updatePartiallyEmittedExpression(node, _expression);
  },
  [SyntaxKind.JsxElement]: (node, visitor) => {
    const _openingElement = visitNode(node.openingElement, visitor, isJsxOpeningElement);
    const _children = visitNodes(node.children, visitor);
    const _closingElement = visitNode(node.closingElement, visitor, isJsxClosingElement);
    return updateJsxElement(node, _openingElement, _children, _closingElement);
  },
  [SyntaxKind.JsxAttributes]: (node, visitor) => {
    const _properties = visitNodes(node.properties, visitor);
    return updateJsxAttributes(node, _properties);
  },
  [SyntaxKind.JsxNamespacedName]: (node, visitor) => {
    const _namespace = visitNode(node.namespace, visitor, isIdentifier);
    const _name = visitNode(node.name, visitor, isIdentifier);
    return updateJsxNamespacedName(node, _namespace, _name);
  },
  [SyntaxKind.JsxOpeningElement]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isJsxTagNameExpression);
    const _typeArguments = visitNodes(node.typeArguments, visitor);
    const _attributes = visitNode(node.attributes, visitor, isJsxAttributes);
    return updateJsxOpeningElement(node, _tagName, _typeArguments, _attributes);
  },
  [SyntaxKind.JsxSelfClosingElement]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isJsxTagNameExpression);
    const _typeArguments = visitNodes(node.typeArguments, visitor);
    const _attributes = visitNode(node.attributes, visitor, isJsxAttributes);
    return updateJsxSelfClosingElement(node, _tagName, _typeArguments, _attributes);
  },
  [SyntaxKind.JsxFragment]: (node, visitor) => {
    const _openingFragment = visitNode(node.openingFragment, visitor, isJsxOpeningFragment);
    const _children = visitNodes(node.children, visitor);
    const _closingFragment = visitNode(node.closingFragment, visitor, isJsxClosingFragment);
    return updateJsxFragment(node, _openingFragment, _children, _closingFragment);
  },
  [SyntaxKind.JsxAttribute]: (node, visitor) => {
    const _name = visitNode(node.name, visitor, isJsxAttributeName);
    const _initializer = visitNode(node.initializer, visitor, isJsxAttributeValue);
    return updateJsxAttribute(node, _name, _initializer);
  },
  [SyntaxKind.JsxSpreadAttribute]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateJsxSpreadAttribute(node, _expression);
  },
  [SyntaxKind.JsxClosingElement]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isJsxTagNameExpression);
    return updateJsxClosingElement(node, _tagName);
  },
  [SyntaxKind.JsxExpression]: (node, visitor) => {
    const _dotDotDotToken = visitNode(node.dotDotDotToken, visitor, isDotDotDotToken);
    const _expression = visitNode(node.expression, visitor, isExpression);
    return updateJsxExpression(node, _dotDotDotToken, _expression);
  },
  [SyntaxKind.SyntaxList]: (node, visitor) => {
    const _children = visitNodesArray(node.children, visitor);
    return updateSyntaxList(node, _children);
  },
  [SyntaxKind.JSDoc]: (node, visitor) => {
    const _comment = visitNodes(node.comment, visitor);
    const _tags = visitNodes(node.tags, visitor);
    return updateJSDoc(node, _comment, _tags);
  },
  [SyntaxKind.JSDocTypeExpression]: (node, visitor) => {
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateJSDocTypeExpression(node, _type);
  },
  [SyntaxKind.JSDocNonNullableType]: (node, visitor) => {
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateJSDocNonNullableType(node, _type);
  },
  [SyntaxKind.JSDocNullableType]: (node, visitor) => {
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateJSDocNullableType(node, _type);
  },
  [SyntaxKind.JSDocVariadicType]: (node, visitor) => {
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateJSDocVariadicType(node, _type);
  },
  [SyntaxKind.JSDocOptionalType]: (node, visitor) => {
    const _type = visitNode(node.type, visitor, isTypeNode);
    return updateJSDocOptionalType(node, _type);
  },
  [SyntaxKind.JSDocTypeTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _typeExpression = visitNode(node.typeExpression, visitor);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocTypeTag(node, _tagName, _typeExpression, _comment);
  },
  [SyntaxKind.JSDocUnknownTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocUnknownTag(node, _tagName, _comment);
  },
  [SyntaxKind.JSDocTemplateTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _constraint = visitNode(node.constraint, visitor);
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocTemplateTag(node, _tagName, _constraint, _typeParameters, _comment);
  },
  [SyntaxKind.JSDocReturnTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _typeExpression = visitNode(node.typeExpression, visitor, isTypeNode);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocReturnTag(node, _tagName, _typeExpression, _comment);
  },
  [SyntaxKind.JSDocPublicTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocPublicTag(node, _tagName, _comment);
  },
  [SyntaxKind.JSDocPrivateTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocPrivateTag(node, _tagName, _comment);
  },
  [SyntaxKind.JSDocProtectedTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocProtectedTag(node, _tagName, _comment);
  },
  [SyntaxKind.JSDocReadonlyTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocReadonlyTag(node, _tagName, _comment);
  },
  [SyntaxKind.JSDocOverrideTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocOverrideTag(node, _tagName, _comment);
  },
  [SyntaxKind.JSDocDeprecatedTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocDeprecatedTag(node, _tagName, _comment);
  },
  [SyntaxKind.JSDocSeeTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _nameExpression = visitNode(node.nameExpression, visitor, isTypeNode);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocSeeTag(node, _tagName, _nameExpression, _comment);
  },
  [SyntaxKind.JSDocImplementsTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _className = visitNode(node.className, visitor, isTypeReferenceNode);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocImplementsTag(node, _tagName, _className, _comment);
  },
  [SyntaxKind.JSDocAugmentsTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _className = visitNode(node.className, visitor, isTypeReferenceNode);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocAugmentsTag(node, _tagName, _className, _comment);
  },
  [SyntaxKind.JSDocSatisfiesTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _typeExpression = visitNode(node.typeExpression, visitor, isTypeNode);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocSatisfiesTag(node, _tagName, _typeExpression, _comment);
  },
  [SyntaxKind.JSDocThrowsTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _typeExpression = visitNode(node.typeExpression, visitor, isTypeNode);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocThrowsTag(node, _tagName, _typeExpression, _comment);
  },
  [SyntaxKind.JSDocThisTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _typeExpression = visitNode(node.typeExpression, visitor, isTypeNode);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocThisTag(node, _tagName, _typeExpression, _comment);
  },
  [SyntaxKind.JSDocImportTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _importClause = visitNode(node.importClause, visitor, isImportClause);
    const _moduleSpecifier = visitNode(node.moduleSpecifier, visitor, isExpression);
    const _attributes = visitNode(node.attributes, visitor, isImportAttributes);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocImportTag(node, _tagName, _importClause, _moduleSpecifier, _attributes, _comment);
  },
  [SyntaxKind.JSDocCallbackTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _typeExpression = visitNode(node.typeExpression, visitor, isTypeNode);
    const _name = visitNode(node.name, visitor, isJSDocFullName);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocCallbackTag(node, _tagName, _typeExpression, _name, _comment);
  },
  [SyntaxKind.JSDocOverloadTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _typeExpression = visitNode(node.typeExpression, visitor, isTypeNode);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocOverloadTag(node, _tagName, _typeExpression, _comment);
  },
  [SyntaxKind.JSDocTypedefTag]: (node, visitor) => {
    const _tagName = visitNode(node.tagName, visitor, isIdentifier);
    const _typeExpression = visitNode(node.typeExpression, visitor, isJSDocTypeExpressionOrJSDocTypeLiteral);
    const _name = visitNode(node.name, visitor, isJSDocFullName);
    const _comment = visitNodes(node.comment, visitor);
    return updateJSDocTypedefTag(node, _tagName, _typeExpression, _name, _comment);
  },
  [SyntaxKind.JSDocSignature]: (node, visitor) => {
    const _typeParameters = visitNodes(node.typeParameters, visitor);
    const _parameters = visitNodes(node.parameters, visitor);
    const _type = visitNode(node.type, visitor, isJSDocReturnTag);
    return updateJSDocSignature(node, _typeParameters, _parameters, _type);
  },
  [SyntaxKind.JSDocNameReference]: (node, visitor) => {
    const _name = visitNode(node.name, visitor, isEntityName);
    return updateJSDocNameReference(node, _name);
  },
  [SyntaxKind.SourceFile]: (node, visitor) => {
    const _statements = visitNodes(node.statements, visitor);
    const _endOfFileToken = visitNode(node.endOfFileToken, visitor, isEndOfFile);
    return updateSourceFile(node, _statements, _endOfFileToken);
  },
  [SyntaxKind.ModuleDeclaration]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _name = visitNode(node.name, visitor, isModuleName);
    const _attributes = visitNode(node.attributes, visitor, isTypeLiteralNode);
    const _body = visitNode(node.body, visitor, isModuleBody);
    return updateModuleDeclaration(node, _modifiers, _name, _attributes, _body);
  },
  [SyntaxKind.ImportEqualsDeclaration]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _name = visitNode(node.name, visitor, isIdentifier);
    const _moduleReference = visitNode(node.moduleReference, visitor, isModuleReference);
    return updateImportEqualsDeclaration(node, _modifiers, _name, _moduleReference);
  },
  [SyntaxKind.ExportDeclaration]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _exportClause = visitNode(node.exportClause, visitor, isNamedExportBindings);
    const _moduleSpecifier = visitNode(node.moduleSpecifier, visitor, isExpression);
    const _attributes = visitNode(node.attributes, visitor, isImportAttributes);
    return updateExportDeclaration(node, _modifiers, _exportClause, _moduleSpecifier, _attributes);
  },
  [SyntaxKind.ImportType]: (node, visitor) => {
    const _argument = visitNode(node.argument, visitor, isTypeNode);
    const _attributes = visitNode(node.attributes, visitor, isImportAttributes);
    const _qualifier = visitNode(node.qualifier, visitor, isEntityName);
    const _typeArguments = visitNodes(node.typeArguments, visitor);
    return updateImportTypeNode(node, _argument, _attributes, _qualifier, _typeArguments);
  },
  [SyntaxKind.ImportClause]: (node, visitor) => {
    const _name = visitNode(node.name, visitor, isIdentifier);
    const _namedBindings = visitNode(node.namedBindings, visitor, isNamedImportBindings);
    return updateImportClause(node, _name, _namedBindings);
  },
  [SyntaxKind.ImportSpecifier]: (node, visitor) => {
    const _propertyName = visitNode(node.propertyName, visitor, isModuleExportName);
    const _name = visitNode(node.name, visitor, isIdentifier);
    return updateImportSpecifier(node, _propertyName, _name);
  },
  [SyntaxKind.JSDocLink]: (node, visitor) => {
    const _name = visitNode(node.name, visitor, isEntityName);
    return updateJSDocLink(node, _name);
  },
  [SyntaxKind.JSDocLinkPlain]: (node, visitor) => {
    const _name = visitNode(node.name, visitor, isEntityName);
    return updateJSDocLinkPlain(node, _name);
  },
  [SyntaxKind.JSDocLinkCode]: (node, visitor) => {
    const _name = visitNode(node.name, visitor, isEntityName);
    return updateJSDocLinkCode(node, _name);
  },
  [SyntaxKind.TypeParameter]: (node, visitor) => {
    const _modifiers = visitNodes(node.modifiers, visitor);
    const _name = visitNode(node.name, visitor, isIdentifier);
    const _constraint = visitNode(node.constraint, visitor, isTypeNode);
    const _expression = visitNode(node.expression, visitor, isExpression);
    const _defaultType = visitNode(node.defaultType, visitor, isTypeNode);
    return updateTypeParameterDeclaration(node, _modifiers, _name, _constraint, _expression, _defaultType);
  },
  [SyntaxKind.SyntheticReferenceExpression]: (node, visitor) => {
    const _expression = visitNode(node.expression, visitor, isExpression);
    const _thisArg = visitNode(node.thisArg, visitor, isExpression);
    return updateSyntheticReferenceExpression(node, _expression, _thisArg);
  },
  [SyntaxKind.JSDocTypeLiteral]: (node, visitor) => {
    const _jsdocPropertyTags = visitNodesArray(node.jsdocPropertyTags, visitor);
    return updateJSDocTypeLiteral(node, _jsdocPropertyTags);
  },
  [SyntaxKind.ForInStatement]: (node, visitor) => {
    const _awaitModifier = visitNode(node.awaitModifier, visitor, isAwaitKeyword);
    const _initializer = visitNode(node.initializer, visitor, isForInitializer);
    const _expression = visitNode(node.expression, visitor, isExpression);
    const _statement = visitNode(node.statement, visitor, isStatement);
    return updateForInStatement(node, _awaitModifier, _initializer, _expression, _statement);
  },
  [SyntaxKind.ForOfStatement]: (node, visitor) => {
    const _awaitModifier = visitNode(node.awaitModifier, visitor, isAwaitKeyword);
    const _initializer = visitNode(node.initializer, visitor, isForInitializer);
    const _expression = visitNode(node.expression, visitor, isExpression);
    const _statement = visitNode(node.statement, visitor, isStatement);
    return updateForOfStatement(node, _awaitModifier, _initializer, _expression, _statement);
  },
  [SyntaxKind.ObjectBindingPattern]: (node, visitor) => {
    const _elements = visitNodes(node.elements, visitor);
    return updateObjectBindingPattern(node, _elements);
  },
  [SyntaxKind.ArrayBindingPattern]: (node, visitor) => {
    const _elements = visitNodes(node.elements, visitor);
    return updateArrayBindingPattern(node, _elements);
  },
  [SyntaxKind.JSDocParameterTag]: visitEachChildOfJSDocParameterOrPropertyTag,
  [SyntaxKind.JSDocPropertyTag]: visitEachChildOfJSDocParameterOrPropertyTag
};

// packages/typescript-hooks/node_modules/typescript/dist/ast/visitor.js
function visitNodeForEachChild(cbNode, node) {
  return node ? cbNode(node) : void 0;
}
function visitNodesForEachChild(cbNode, cbNodes, nodes) {
  if (!nodes)
    return void 0;
  if (cbNodes)
    return cbNodes(nodes);
  for (const node of nodes) {
    const result = cbNode(node);
    if (result)
      return result;
  }
  return void 0;
}
function forEachChildOfJSDocParameterOrPropertyTag(data, cbNode, cbNodes) {
  return visitNodeForEachChild(cbNode, data.tagName) || (data.isNameFirst ? visitNodeForEachChild(cbNode, data.name) || visitNodeForEachChild(cbNode, data.typeExpression) : visitNodeForEachChild(cbNode, data.typeExpression) || visitNodeForEachChild(cbNode, data.name)) || visitNodesForEachChild(cbNode, cbNodes, data.comment);
}
function* yieldEachChildOfJSDocParameterOrPropertyTag(data) {
  if (data.tagName) {
    const res = yield data.tagName;
    if (res)
      return res;
  }
  if (data.isNameFirst) {
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.typeExpression) {
      const res = yield data.typeExpression;
      if (res)
        return res;
    }
  } else {
    if (data.typeExpression) {
      const res = yield data.typeExpression;
      if (res)
        return res;
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
  }
  if (data.comment) {
    for (const node of data.comment) {
      const res = yield node;
      if (res)
        return res;
    }
  }
}
function visitEachChildOfJSDocParameterOrPropertyTag(node, visitor) {
  const _tagName = visitNode(node.tagName, visitor, isIdentifier);
  let _name, _typeExpression;
  if (node.isNameFirst) {
    _name = visitNode(node.name, visitor, isEntityName);
    _typeExpression = visitNode(node.typeExpression, visitor, isTypeNode);
  } else {
    _typeExpression = visitNode(node.typeExpression, visitor, isTypeNode);
    _name = visitNode(node.name, visitor, isEntityName);
  }
  const _comment = visitNodes(node.comment, visitor);
  return node.kind === SyntaxKind.JSDocParameterTag ? updateJSDocParameterTag(node, _tagName, _name, _typeExpression, _comment) : updateJSDocPropertyTag(node, _tagName, _name, _typeExpression, _comment);
}

// packages/typescript-hooks/node_modules/typescript/dist/ast/factory.generated.js
var NodeObject = class {
  kind;
  flags = NodeFlags.Synthesized;
  pos = -1;
  end = -1;
  parent = void 0;
  _data;
  constructor(kind, data) {
    this.kind = kind;
    this._data = data;
  }
  get ambientModuleNames() {
    return this._data?.ambientModuleNames;
  }
  get argument() {
    return this._data?.argument;
  }
  get argumentExpression() {
    return this._data?.argumentExpression;
  }
  get arguments() {
    return this._data?.arguments;
  }
  get assertsModifier() {
    return this._data?.assertsModifier;
  }
  get asteriskToken() {
    return this._data?.asteriskToken;
  }
  get attributes() {
    return this._data?.attributes;
  }
  get awaitModifier() {
    return this._data?.awaitModifier;
  }
  get block() {
    return this._data?.block;
  }
  get body() {
    return this._data?.body;
  }
  get canonicalSourceFileName() {
    return this._data?.canonicalSourceFileName;
  }
  get caseBlock() {
    return this._data?.caseBlock;
  }
  get catchClause() {
    return this._data?.catchClause;
  }
  get checkType() {
    return this._data?.checkType;
  }
  get children() {
    return this._data?.children;
  }
  get className() {
    return this._data?.className;
  }
  get clauses() {
    return this._data?.clauses;
  }
  get closingElement() {
    return this._data?.closingElement;
  }
  get closingFragment() {
    return this._data?.closingFragment;
  }
  get colonToken() {
    return this._data?.colonToken;
  }
  get comment() {
    return this._data?.comment;
  }
  get condition() {
    return this._data?.condition;
  }
  get constraint() {
    return this._data?.constraint;
  }
  get containsOnlyTriviaWhiteSpaces() {
    return this._data?.containsOnlyTriviaWhiteSpaces;
  }
  get contentMapper() {
    return this._data?.contentMapper;
  }
  get declarationList() {
    return this._data?.declarationList;
  }
  get declarations() {
    return this._data?.declarations;
  }
  get defaultType() {
    return this._data?.defaultType;
  }
  get diagnosticDirectives() {
    return this._data?.diagnosticDirectives;
  }
  get dotDotDotToken() {
    return this._data?.dotDotDotToken;
  }
  get elementType() {
    return this._data?.elementType;
  }
  get elements() {
    return this._data?.elements;
  }
  get elseStatement() {
    return this._data?.elseStatement;
  }
  get endOfFileToken() {
    return this._data?.endOfFileToken;
  }
  get equalsGreaterThanToken() {
    return this._data?.equalsGreaterThanToken;
  }
  get equalsToken() {
    return this._data?.equalsToken;
  }
  get exclamationToken() {
    return this._data?.exclamationToken;
  }
  get exportClause() {
    return this._data?.exportClause;
  }
  get exprName() {
    return this._data?.exprName;
  }
  get expression() {
    return this._data?.expression;
  }
  get extendsType() {
    return this._data?.extendsType;
  }
  get externalModuleIndicator() {
    return this._data?.externalModuleIndicator;
  }
  get falseType() {
    return this._data?.falseType;
  }
  get fileName() {
    return this._data?.fileName;
  }
  get finallyBlock() {
    return this._data?.finallyBlock;
  }
  get head() {
    return this._data?.head;
  }
  get heritageClauses() {
    return this._data?.heritageClauses;
  }
  get importClause() {
    return this._data?.importClause;
  }
  get imports() {
    return this._data?.imports;
  }
  get incrementor() {
    return this._data?.incrementor;
  }
  get indexType() {
    return this._data?.indexType;
  }
  get initializer() {
    return this._data?.initializer;
  }
  get isArrayType() {
    return this._data?.isArrayType;
  }
  get isBracketed() {
    return this._data?.isBracketed;
  }
  get isDeclarationFile() {
    return this._data?.isDeclarationFile;
  }
  get isExportEquals() {
    return this._data?.isExportEquals;
  }
  get isNameFirst() {
    return this._data?.isNameFirst;
  }
  get isSpread() {
    return this._data?.isSpread;
  }
  get isTypeOf() {
    return this._data?.isTypeOf;
  }
  get isTypeOnly() {
    return this._data?.isTypeOnly;
  }
  get jsdocPropertyTags() {
    return this._data?.jsdocPropertyTags;
  }
  get keyword() {
    return this._data?.keyword;
  }
  get keywordToken() {
    return this._data?.keywordToken;
  }
  get label() {
    return this._data?.label;
  }
  get languageVariant() {
    return this._data?.languageVariant;
  }
  get left() {
    return this._data?.left;
  }
  get libReferenceDirectives() {
    return this._data?.libReferenceDirectives;
  }
  get literal() {
    return this._data?.literal;
  }
  get members() {
    return this._data?.members;
  }
  get modifiers() {
    return this._data?.modifiers;
  }
  get moduleAugmentations() {
    return this._data?.moduleAugmentations;
  }
  get moduleReference() {
    return this._data?.moduleReference;
  }
  get moduleSpecifier() {
    return this._data?.moduleSpecifier;
  }
  get multiLine() {
    return this._data?.multiLine;
  }
  get name() {
    return this._data?.name;
  }
  get nameExpression() {
    return this._data?.nameExpression;
  }
  get nameType() {
    return this._data?.nameType;
  }
  get namedBindings() {
    return this._data?.namedBindings;
  }
  get namespace() {
    return this._data?.namespace;
  }
  get objectAssignmentInitializer() {
    return this._data?.objectAssignmentInitializer;
  }
  get objectType() {
    return this._data?.objectType;
  }
  get openingElement() {
    return this._data?.openingElement;
  }
  get openingFragment() {
    return this._data?.openingFragment;
  }
  get operand() {
    return this._data?.operand;
  }
  get operator() {
    return this._data?.operator;
  }
  get operatorToken() {
    return this._data?.operatorToken;
  }
  get originalText() {
    return this._data?.originalText;
  }
  get parameterName() {
    return this._data?.parameterName;
  }
  get parameters() {
    return this._data?.parameters;
  }
  get path() {
    return this._data?.path;
  }
  get phaseModifier() {
    return this._data?.phaseModifier;
  }
  get postfixToken() {
    return this._data?.postfixToken;
  }
  get properties() {
    return this._data?.properties;
  }
  get propertyName() {
    return this._data?.propertyName;
  }
  get qualifier() {
    return this._data?.qualifier;
  }
  get questionDotToken() {
    return this._data?.questionDotToken;
  }
  get questionToken() {
    return this._data?.questionToken;
  }
  get rawText() {
    return this._data?.rawText;
  }
  get readonlyToken() {
    return this._data?.readonlyToken;
  }
  get referencedFiles() {
    return this._data?.referencedFiles;
  }
  get right() {
    return this._data?.right;
  }
  get scriptKind() {
    return this._data?.scriptKind;
  }
  get spanMap() {
    return this._data?.spanMap;
  }
  get statement() {
    return this._data?.statement;
  }
  get statements() {
    return this._data?.statements;
  }
  get supplementalSourceFileNames() {
    return this._data?.supplementalSourceFileNames;
  }
  get tag() {
    return this._data?.tag;
  }
  get tagName() {
    return this._data?.tagName;
  }
  get tags() {
    return this._data?.tags;
  }
  get template() {
    return this._data?.template;
  }
  get templateFlags() {
    return this._data?.templateFlags;
  }
  get templateSpans() {
    return this._data?.templateSpans;
  }
  get text() {
    return this._data?.text;
  }
  get thenStatement() {
    return this._data?.thenStatement;
  }
  get thisArg() {
    return this._data?.thisArg;
  }
  get token() {
    return this._data?.token;
  }
  get tokenCache() {
    return this._data?.tokenCache;
  }
  get tokenFlags() {
    return this._data?.tokenFlags;
  }
  get trueType() {
    return this._data?.trueType;
  }
  get tryBlock() {
    return this._data?.tryBlock;
  }
  get tupleNameSource() {
    return this._data?.tupleNameSource;
  }
  get type() {
    return this._data?.type;
  }
  get typeArguments() {
    return this._data?.typeArguments;
  }
  get typeExpression() {
    return this._data?.typeExpression;
  }
  get typeName() {
    return this._data?.typeName;
  }
  get typeParameter() {
    return this._data?.typeParameter;
  }
  get typeParameters() {
    return this._data?.typeParameters;
  }
  get typeReferenceDirectives() {
    return this._data?.typeReferenceDirectives;
  }
  get types() {
    return this._data?.types;
  }
  get value() {
    return this._data?.value;
  }
  get variableDeclaration() {
    return this._data?.variableDeclaration;
  }
  get virtualFileName() {
    return this._data?.virtualFileName;
  }
  get whenFalse() {
    return this._data?.whenFalse;
  }
  get whenTrue() {
    return this._data?.whenTrue;
  }
  get modifierFlags() {
    let flags = ModifierFlags.None;
    for (const modifier of this.modifiers ?? []) {
      flags |= modifierToFlag(modifier.kind);
    }
    return flags;
  }
  getModifiers() {
    return getModifiers(this);
  }
  forEachChild(visitor, visitArray) {
    const fn = forEachChildTable[this.kind];
    return fn ? fn(this._data, visitor, visitArray) : void 0;
  }
  childrenIter() {
    const fn = yieldEachChildTable[this.kind];
    return fn ? fn(this._data) : emptyChildrenIter();
  }
  getSourceFile() {
    let node = this;
    while (node.parent)
      node = node.parent;
    return node;
  }
  getStart(sourceFile, includeJsDocComment) {
    return getTokenPosOfNode(this, sourceFile ?? this.getSourceFile(), includeJsDocComment);
  }
  getFullStart() {
    return this.pos;
  }
  getEnd() {
    return this.end;
  }
  getWidth(sourceFile) {
    return this.getEnd() - this.getStart(sourceFile);
  }
  getFullWidth() {
    return this.end - this.pos;
  }
  getLeadingTriviaWidth(sourceFile) {
    return this.getStart(sourceFile) - this.pos;
  }
  getFullText(sourceFile) {
    return (sourceFile ?? this.getSourceFile()).text.substring(this.pos, this.end);
  }
  getText(sourceFile) {
    sourceFile ??= this.getSourceFile();
    return sourceFile.text.substring(this.getStart(sourceFile), this.end);
  }
  getChildCount(sourceFile) {
    return this.getChildren(sourceFile).length;
  }
  getChildAt(index, sourceFile) {
    return this.getChildren(sourceFile)[index];
  }
  getChildren(sourceFile) {
    return getChildren(this, sourceFile ?? this.getSourceFile());
  }
  getFirstToken(sourceFile) {
    return getFirstToken(this, sourceFile ?? this.getSourceFile());
  }
  getLastToken(sourceFile) {
    return getLastToken(this, sourceFile ?? this.getSourceFile());
  }
};
function isNodeArray(array) {
  return "pos" in array && "end" in array;
}
function createNodeArray(elements, pos = -1, end = -1) {
  if (isNodeArray(elements))
    return elements;
  const arr = elements.slice();
  arr.pos = pos;
  arr.end = end;
  arr.transformFlags = 0;
  return arr;
}
function update(updated, original) {
  updated.pos = original.pos;
  updated.end = original.end;
  return setOriginalNode(updated, original);
}
var forEachChildTable = {
  [SyntaxKind.QualifiedName]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.left) || visitNode2(cbNode, data.right),
  [SyntaxKind.ComputedPropertyName]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression),
  [SyntaxKind.Decorator]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression),
  [SyntaxKind.IfStatement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression) || visitNode2(cbNode, data.thenStatement) || visitNode2(cbNode, data.elseStatement),
  [SyntaxKind.DoStatement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.statement) || visitNode2(cbNode, data.expression),
  [SyntaxKind.WhileStatement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression) || visitNode2(cbNode, data.statement),
  [SyntaxKind.ForStatement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.initializer) || visitNode2(cbNode, data.condition) || visitNode2(cbNode, data.incrementor) || visitNode2(cbNode, data.statement),
  [SyntaxKind.BreakStatement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.label),
  [SyntaxKind.ContinueStatement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.label),
  [SyntaxKind.ReturnStatement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression),
  [SyntaxKind.WithStatement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression) || visitNode2(cbNode, data.statement),
  [SyntaxKind.SwitchStatement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression) || visitNode2(cbNode, data.caseBlock),
  [SyntaxKind.CaseBlock]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.clauses),
  [SyntaxKind.CaseClause]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression) || visitNodes2(cbNode, cbNodes, data.statements),
  [SyntaxKind.DefaultClause]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.statements),
  [SyntaxKind.ThrowStatement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression),
  [SyntaxKind.TryStatement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tryBlock) || visitNode2(cbNode, data.catchClause) || visitNode2(cbNode, data.finallyBlock),
  [SyntaxKind.CatchClause]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.variableDeclaration) || visitNode2(cbNode, data.block),
  [SyntaxKind.LabeledStatement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.label) || visitNode2(cbNode, data.statement),
  [SyntaxKind.ExpressionStatement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression),
  [SyntaxKind.Block]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.statements),
  [SyntaxKind.VariableStatement]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.declarationList),
  [SyntaxKind.VariableDeclaration]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.name) || visitNode2(cbNode, data.exclamationToken) || visitNode2(cbNode, data.type) || visitNode2(cbNode, data.initializer),
  [SyntaxKind.VariableDeclarationList]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.declarations),
  [SyntaxKind.Parameter]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.dotDotDotToken) || visitNode2(cbNode, data.name) || visitNode2(cbNode, data.questionToken) || visitNode2(cbNode, data.type) || visitNode2(cbNode, data.initializer),
  [SyntaxKind.BindingElement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.dotDotDotToken) || visitNode2(cbNode, data.propertyName) || visitNode2(cbNode, data.name) || visitNode2(cbNode, data.initializer),
  [SyntaxKind.MissingDeclaration]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers),
  [SyntaxKind.FunctionDeclaration]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.asteriskToken) || visitNode2(cbNode, data.name) || visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNodes2(cbNode, cbNodes, data.parameters) || visitNode2(cbNode, data.type) || visitNode2(cbNode, data.body),
  [SyntaxKind.ClassDeclaration]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.name) || visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNodes2(cbNode, cbNodes, data.heritageClauses) || visitNodes2(cbNode, cbNodes, data.members),
  [SyntaxKind.ClassExpression]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.name) || visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNodes2(cbNode, cbNodes, data.heritageClauses) || visitNodes2(cbNode, cbNodes, data.members),
  [SyntaxKind.HeritageClause]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.types),
  [SyntaxKind.InterfaceDeclaration]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.name) || visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNodes2(cbNode, cbNodes, data.heritageClauses) || visitNodes2(cbNode, cbNodes, data.members),
  [SyntaxKind.TypeAliasDeclaration]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.name) || visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNode2(cbNode, data.type),
  [SyntaxKind.JSTypeAliasDeclaration]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.name) || visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNode2(cbNode, data.type),
  [SyntaxKind.EnumMember]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.name) || visitNode2(cbNode, data.initializer),
  [SyntaxKind.EnumDeclaration]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.name) || visitNodes2(cbNode, cbNodes, data.members),
  [SyntaxKind.ModuleBlock]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.statements),
  [SyntaxKind.ImportDeclaration]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.importClause) || visitNode2(cbNode, data.moduleSpecifier) || visitNode2(cbNode, data.attributes),
  [SyntaxKind.JSImportDeclaration]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.importClause) || visitNode2(cbNode, data.moduleSpecifier) || visitNode2(cbNode, data.attributes),
  [SyntaxKind.ExternalModuleReference]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression),
  [SyntaxKind.NamespaceImport]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.name),
  [SyntaxKind.NamedImports]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.elements),
  [SyntaxKind.ExportAssignment]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.type) || visitNode2(cbNode, data.expression),
  [SyntaxKind.NamespaceExportDeclaration]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.name),
  [SyntaxKind.NamespaceExport]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.name),
  [SyntaxKind.NamedExports]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.elements),
  [SyntaxKind.ExportSpecifier]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.propertyName) || visitNode2(cbNode, data.name),
  [SyntaxKind.CallSignature]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNodes2(cbNode, cbNodes, data.parameters) || visitNode2(cbNode, data.type),
  [SyntaxKind.ConstructSignature]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNodes2(cbNode, cbNodes, data.parameters) || visitNode2(cbNode, data.type),
  [SyntaxKind.Constructor]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNodes2(cbNode, cbNodes, data.parameters) || visitNode2(cbNode, data.type) || visitNode2(cbNode, data.body),
  [SyntaxKind.GetAccessor]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.name) || visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNodes2(cbNode, cbNodes, data.parameters) || visitNode2(cbNode, data.type) || visitNode2(cbNode, data.body),
  [SyntaxKind.SetAccessor]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.name) || visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNodes2(cbNode, cbNodes, data.parameters) || visitNode2(cbNode, data.type) || visitNode2(cbNode, data.body),
  [SyntaxKind.IndexSignature]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNodes2(cbNode, cbNodes, data.parameters) || visitNode2(cbNode, data.type),
  [SyntaxKind.MethodSignature]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.name) || visitNode2(cbNode, data.postfixToken) || visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNodes2(cbNode, cbNodes, data.parameters) || visitNode2(cbNode, data.type),
  [SyntaxKind.MethodDeclaration]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.asteriskToken) || visitNode2(cbNode, data.name) || visitNode2(cbNode, data.postfixToken) || visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNodes2(cbNode, cbNodes, data.parameters) || visitNode2(cbNode, data.type) || visitNode2(cbNode, data.body),
  [SyntaxKind.PropertySignature]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.name) || visitNode2(cbNode, data.postfixToken) || visitNode2(cbNode, data.type) || visitNode2(cbNode, data.initializer),
  [SyntaxKind.PropertyDeclaration]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.name) || visitNode2(cbNode, data.postfixToken) || visitNode2(cbNode, data.type) || visitNode2(cbNode, data.initializer),
  [SyntaxKind.ClassStaticBlockDeclaration]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.body),
  [SyntaxKind.BinaryExpression]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.left) || visitNode2(cbNode, data.type) || visitNode2(cbNode, data.operatorToken) || visitNode2(cbNode, data.right),
  [SyntaxKind.PrefixUnaryExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.operand),
  [SyntaxKind.PostfixUnaryExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.operand),
  [SyntaxKind.YieldExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.asteriskToken) || visitNode2(cbNode, data.expression),
  [SyntaxKind.ArrowFunction]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNodes2(cbNode, cbNodes, data.parameters) || visitNode2(cbNode, data.type) || visitNode2(cbNode, data.equalsGreaterThanToken) || visitNode2(cbNode, data.body),
  [SyntaxKind.FunctionExpression]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.asteriskToken) || visitNode2(cbNode, data.name) || visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNodes2(cbNode, cbNodes, data.parameters) || visitNode2(cbNode, data.type) || visitNode2(cbNode, data.body),
  [SyntaxKind.AsExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression) || visitNode2(cbNode, data.type),
  [SyntaxKind.SatisfiesExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression) || visitNode2(cbNode, data.type),
  [SyntaxKind.ConditionalExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.condition) || visitNode2(cbNode, data.questionToken) || visitNode2(cbNode, data.whenTrue) || visitNode2(cbNode, data.colonToken) || visitNode2(cbNode, data.whenFalse),
  [SyntaxKind.PropertyAccessExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression) || visitNode2(cbNode, data.questionDotToken) || visitNode2(cbNode, data.name),
  [SyntaxKind.ElementAccessExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression) || visitNode2(cbNode, data.questionDotToken) || visitNode2(cbNode, data.argumentExpression),
  [SyntaxKind.CallExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression) || visitNode2(cbNode, data.questionDotToken) || visitNodes2(cbNode, cbNodes, data.typeArguments) || visitNodes2(cbNode, cbNodes, data.arguments),
  [SyntaxKind.NewExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression) || visitNodes2(cbNode, cbNodes, data.typeArguments) || visitNodes2(cbNode, cbNodes, data.arguments),
  [SyntaxKind.MetaProperty]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.name),
  [SyntaxKind.NonNullExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression),
  [SyntaxKind.SpreadElement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression),
  [SyntaxKind.TemplateExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.head) || visitNodes2(cbNode, cbNodes, data.templateSpans),
  [SyntaxKind.TemplateSpan]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression) || visitNode2(cbNode, data.literal),
  [SyntaxKind.TaggedTemplateExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tag) || visitNode2(cbNode, data.questionDotToken) || visitNodes2(cbNode, cbNodes, data.typeArguments) || visitNode2(cbNode, data.template),
  [SyntaxKind.ParenthesizedExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression),
  [SyntaxKind.ArrayLiteralExpression]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.elements),
  [SyntaxKind.ObjectLiteralExpression]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.properties),
  [SyntaxKind.SpreadAssignment]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression),
  [SyntaxKind.PropertyAssignment]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.name) || visitNode2(cbNode, data.postfixToken) || visitNode2(cbNode, data.type) || visitNode2(cbNode, data.initializer),
  [SyntaxKind.ShorthandPropertyAssignment]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.name) || visitNode2(cbNode, data.postfixToken) || visitNode2(cbNode, data.type) || visitNode2(cbNode, data.equalsToken) || visitNode2(cbNode, data.objectAssignmentInitializer),
  [SyntaxKind.DeleteExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression),
  [SyntaxKind.TypeOfExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression),
  [SyntaxKind.VoidExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression),
  [SyntaxKind.AwaitExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression),
  [SyntaxKind.TypeAssertionExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.type) || visitNode2(cbNode, data.expression),
  [SyntaxKind.UnionType]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.types),
  [SyntaxKind.IntersectionType]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.types),
  [SyntaxKind.ConditionalType]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.checkType) || visitNode2(cbNode, data.extendsType) || visitNode2(cbNode, data.trueType) || visitNode2(cbNode, data.falseType),
  [SyntaxKind.TypeOperator]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.type),
  [SyntaxKind.InferType]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.typeParameter),
  [SyntaxKind.ArrayType]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.elementType),
  [SyntaxKind.IndexedAccessType]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.objectType) || visitNode2(cbNode, data.indexType),
  [SyntaxKind.TypeReference]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.typeName) || visitNodes2(cbNode, cbNodes, data.typeArguments),
  [SyntaxKind.ExpressionWithTypeArguments]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression) || visitNodes2(cbNode, cbNodes, data.typeArguments),
  [SyntaxKind.LiteralType]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.literal),
  [SyntaxKind.TypePredicate]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.assertsModifier) || visitNode2(cbNode, data.parameterName) || visitNode2(cbNode, data.type),
  [SyntaxKind.ImportAttribute]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.name) || visitNode2(cbNode, data.value),
  [SyntaxKind.ImportAttributes]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.attributes),
  [SyntaxKind.TypeQuery]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.exprName) || visitNodes2(cbNode, cbNodes, data.typeArguments),
  [SyntaxKind.MappedType]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.readonlyToken) || visitNode2(cbNode, data.typeParameter) || visitNode2(cbNode, data.nameType) || visitNode2(cbNode, data.questionToken) || visitNode2(cbNode, data.type) || visitNodes2(cbNode, cbNodes, data.members),
  [SyntaxKind.TypeLiteral]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.members),
  [SyntaxKind.TupleType]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.elements),
  [SyntaxKind.NamedTupleMember]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.dotDotDotToken) || visitNode2(cbNode, data.name) || visitNode2(cbNode, data.questionToken) || visitNode2(cbNode, data.type),
  [SyntaxKind.OptionalType]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.type),
  [SyntaxKind.RestType]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.type),
  [SyntaxKind.ParenthesizedType]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.type),
  [SyntaxKind.FunctionType]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNodes2(cbNode, cbNodes, data.parameters) || visitNode2(cbNode, data.type),
  [SyntaxKind.ConstructorType]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNodes2(cbNode, cbNodes, data.parameters) || visitNode2(cbNode, data.type),
  [SyntaxKind.TemplateLiteralType]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.head) || visitNodes2(cbNode, cbNodes, data.templateSpans),
  [SyntaxKind.TemplateLiteralTypeSpan]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.type) || visitNode2(cbNode, data.literal),
  [SyntaxKind.SyntheticExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tupleNameSource),
  [SyntaxKind.PartiallyEmittedExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression),
  [SyntaxKind.JsxElement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.openingElement) || visitNodes2(cbNode, cbNodes, data.children) || visitNode2(cbNode, data.closingElement),
  [SyntaxKind.JsxAttributes]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.properties),
  [SyntaxKind.JsxNamespacedName]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.namespace) || visitNode2(cbNode, data.name),
  [SyntaxKind.JsxOpeningElement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNodes2(cbNode, cbNodes, data.typeArguments) || visitNode2(cbNode, data.attributes),
  [SyntaxKind.JsxSelfClosingElement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNodes2(cbNode, cbNodes, data.typeArguments) || visitNode2(cbNode, data.attributes),
  [SyntaxKind.JsxFragment]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.openingFragment) || visitNodes2(cbNode, cbNodes, data.children) || visitNode2(cbNode, data.closingFragment),
  [SyntaxKind.JsxAttribute]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.name) || visitNode2(cbNode, data.initializer),
  [SyntaxKind.JsxSpreadAttribute]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression),
  [SyntaxKind.JsxClosingElement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName),
  [SyntaxKind.JsxExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.dotDotDotToken) || visitNode2(cbNode, data.expression),
  [SyntaxKind.SyntaxList]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.children),
  [SyntaxKind.JSDoc]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.comment) || visitNodes2(cbNode, cbNodes, data.tags),
  [SyntaxKind.JSDocTypeExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.type),
  [SyntaxKind.JSDocNonNullableType]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.type),
  [SyntaxKind.JSDocNullableType]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.type),
  [SyntaxKind.JSDocVariadicType]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.type),
  [SyntaxKind.JSDocOptionalType]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.type),
  [SyntaxKind.JSDocTypeTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNode2(cbNode, data.typeExpression) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocUnknownTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocTemplateTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNode2(cbNode, data.constraint) || visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocReturnTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNode2(cbNode, data.typeExpression) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocPublicTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocPrivateTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocProtectedTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocReadonlyTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocOverrideTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocDeprecatedTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocSeeTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNode2(cbNode, data.nameExpression) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocImplementsTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNode2(cbNode, data.className) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocAugmentsTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNode2(cbNode, data.className) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocSatisfiesTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNode2(cbNode, data.typeExpression) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocThrowsTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNode2(cbNode, data.typeExpression) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocThisTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNode2(cbNode, data.typeExpression) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocImportTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNode2(cbNode, data.importClause) || visitNode2(cbNode, data.moduleSpecifier) || visitNode2(cbNode, data.attributes) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocCallbackTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNode2(cbNode, data.typeExpression) || visitNode2(cbNode, data.name) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocOverloadTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNode2(cbNode, data.typeExpression) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocTypedefTag]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.tagName) || visitNode2(cbNode, data.typeExpression) || visitNode2(cbNode, data.name) || visitNodes2(cbNode, cbNodes, data.comment),
  [SyntaxKind.JSDocSignature]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.typeParameters) || visitNodes2(cbNode, cbNodes, data.parameters) || visitNode2(cbNode, data.type),
  [SyntaxKind.JSDocNameReference]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.name),
  [SyntaxKind.ModuleDeclaration]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.name) || visitNode2(cbNode, data.attributes) || visitNode2(cbNode, data.body),
  [SyntaxKind.ImportEqualsDeclaration]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.name) || visitNode2(cbNode, data.moduleReference),
  [SyntaxKind.ExportDeclaration]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.exportClause) || visitNode2(cbNode, data.moduleSpecifier) || visitNode2(cbNode, data.attributes),
  [SyntaxKind.ImportType]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.argument) || visitNode2(cbNode, data.attributes) || visitNode2(cbNode, data.qualifier) || visitNodes2(cbNode, cbNodes, data.typeArguments),
  [SyntaxKind.ImportClause]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.name) || visitNode2(cbNode, data.namedBindings),
  [SyntaxKind.ImportSpecifier]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.propertyName) || visitNode2(cbNode, data.name),
  [SyntaxKind.JSDocLink]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.name),
  [SyntaxKind.JSDocLinkPlain]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.name),
  [SyntaxKind.JSDocLinkCode]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.name),
  [SyntaxKind.TypeParameter]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.modifiers) || visitNode2(cbNode, data.name) || visitNode2(cbNode, data.constraint) || visitNode2(cbNode, data.expression) || visitNode2(cbNode, data.defaultType),
  [SyntaxKind.SyntheticReferenceExpression]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.expression) || visitNode2(cbNode, data.thisArg),
  [SyntaxKind.JSDocTypeLiteral]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.jsdocPropertyTags),
  [SyntaxKind.ForInStatement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.awaitModifier) || visitNode2(cbNode, data.initializer) || visitNode2(cbNode, data.expression) || visitNode2(cbNode, data.statement),
  [SyntaxKind.ForOfStatement]: (data, cbNode, cbNodes) => visitNode2(cbNode, data.awaitModifier) || visitNode2(cbNode, data.initializer) || visitNode2(cbNode, data.expression) || visitNode2(cbNode, data.statement),
  [SyntaxKind.ObjectBindingPattern]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.elements),
  [SyntaxKind.ArrayBindingPattern]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.elements),
  [SyntaxKind.JSDocParameterTag]: forEachChildOfJSDocParameterOrPropertyTag,
  [SyntaxKind.JSDocPropertyTag]: forEachChildOfJSDocParameterOrPropertyTag,
  [SyntaxKind.SourceFile]: (data, cbNode, cbNodes) => visitNodes2(cbNode, cbNodes, data.statements) || visitNode2(cbNode, data.endOfFileToken)
};
function* emptyChildrenIter() {
  return void 0;
}
var yieldEachChildTable = {
  [SyntaxKind.QualifiedName]: function* (data) {
    if (data.left) {
      const res = yield data.left;
      if (res)
        return res;
    }
    if (data.right) {
      const res = yield data.right;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ComputedPropertyName]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.Decorator]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.IfStatement]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
    if (data.thenStatement) {
      const res = yield data.thenStatement;
      if (res)
        return res;
    }
    if (data.elseStatement) {
      const res = yield data.elseStatement;
      if (res)
        return res;
    }
  },
  [SyntaxKind.DoStatement]: function* (data) {
    if (data.statement) {
      const res = yield data.statement;
      if (res)
        return res;
    }
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.WhileStatement]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
    if (data.statement) {
      const res = yield data.statement;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ForStatement]: function* (data) {
    if (data.initializer) {
      const res = yield data.initializer;
      if (res)
        return res;
    }
    if (data.condition) {
      const res = yield data.condition;
      if (res)
        return res;
    }
    if (data.incrementor) {
      const res = yield data.incrementor;
      if (res)
        return res;
    }
    if (data.statement) {
      const res = yield data.statement;
      if (res)
        return res;
    }
  },
  [SyntaxKind.BreakStatement]: function* (data) {
    if (data.label) {
      const res = yield data.label;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ContinueStatement]: function* (data) {
    if (data.label) {
      const res = yield data.label;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ReturnStatement]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.WithStatement]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
    if (data.statement) {
      const res = yield data.statement;
      if (res)
        return res;
    }
  },
  [SyntaxKind.SwitchStatement]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
    if (data.caseBlock) {
      const res = yield data.caseBlock;
      if (res)
        return res;
    }
  },
  [SyntaxKind.CaseBlock]: function* (data) {
    for (const n of data.clauses) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.CaseClause]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
    for (const n of data.statements) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.DefaultClause]: function* (data) {
    for (const n of data.statements) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ThrowStatement]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.TryStatement]: function* (data) {
    if (data.tryBlock) {
      const res = yield data.tryBlock;
      if (res)
        return res;
    }
    if (data.catchClause) {
      const res = yield data.catchClause;
      if (res)
        return res;
    }
    if (data.finallyBlock) {
      const res = yield data.finallyBlock;
      if (res)
        return res;
    }
  },
  [SyntaxKind.CatchClause]: function* (data) {
    if (data.variableDeclaration) {
      const res = yield data.variableDeclaration;
      if (res)
        return res;
    }
    if (data.block) {
      const res = yield data.block;
      if (res)
        return res;
    }
  },
  [SyntaxKind.LabeledStatement]: function* (data) {
    if (data.label) {
      const res = yield data.label;
      if (res)
        return res;
    }
    if (data.statement) {
      const res = yield data.statement;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ExpressionStatement]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.Block]: function* (data) {
    for (const n of data.statements) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.VariableStatement]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.declarationList) {
      const res = yield data.declarationList;
      if (res)
        return res;
    }
  },
  [SyntaxKind.VariableDeclaration]: function* (data) {
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.exclamationToken) {
      const res = yield data.exclamationToken;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.initializer) {
      const res = yield data.initializer;
      if (res)
        return res;
    }
  },
  [SyntaxKind.VariableDeclarationList]: function* (data) {
    for (const n of data.declarations) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.Parameter]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.dotDotDotToken) {
      const res = yield data.dotDotDotToken;
      if (res)
        return res;
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.questionToken) {
      const res = yield data.questionToken;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.initializer) {
      const res = yield data.initializer;
      if (res)
        return res;
    }
  },
  [SyntaxKind.BindingElement]: function* (data) {
    if (data.dotDotDotToken) {
      const res = yield data.dotDotDotToken;
      if (res)
        return res;
    }
    if (data.propertyName) {
      const res = yield data.propertyName;
      if (res)
        return res;
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.initializer) {
      const res = yield data.initializer;
      if (res)
        return res;
    }
  },
  [SyntaxKind.MissingDeclaration]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.FunctionDeclaration]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.asteriskToken) {
      const res = yield data.asteriskToken;
      if (res)
        return res;
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.parameters) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.body) {
      const res = yield data.body;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ClassDeclaration]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.heritageClauses) {
      for (const n of data.heritageClauses) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.members) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ClassExpression]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.heritageClauses) {
      for (const n of data.heritageClauses) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.members) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.HeritageClause]: function* (data) {
    for (const n of data.types) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.InterfaceDeclaration]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.heritageClauses) {
      for (const n of data.heritageClauses) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.members) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.TypeAliasDeclaration]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JSTypeAliasDeclaration]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.EnumMember]: function* (data) {
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.initializer) {
      const res = yield data.initializer;
      if (res)
        return res;
    }
  },
  [SyntaxKind.EnumDeclaration]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    for (const n of data.members) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ModuleBlock]: function* (data) {
    for (const n of data.statements) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ImportDeclaration]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.importClause) {
      const res = yield data.importClause;
      if (res)
        return res;
    }
    if (data.moduleSpecifier) {
      const res = yield data.moduleSpecifier;
      if (res)
        return res;
    }
    if (data.attributes) {
      const res = yield data.attributes;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JSImportDeclaration]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.importClause) {
      const res = yield data.importClause;
      if (res)
        return res;
    }
    if (data.moduleSpecifier) {
      const res = yield data.moduleSpecifier;
      if (res)
        return res;
    }
    if (data.attributes) {
      const res = yield data.attributes;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ExternalModuleReference]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.NamespaceImport]: function* (data) {
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
  },
  [SyntaxKind.NamedImports]: function* (data) {
    for (const n of data.elements) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ExportAssignment]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.NamespaceExportDeclaration]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
  },
  [SyntaxKind.NamespaceExport]: function* (data) {
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
  },
  [SyntaxKind.NamedExports]: function* (data) {
    for (const n of data.elements) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ExportSpecifier]: function* (data) {
    if (data.propertyName) {
      const res = yield data.propertyName;
      if (res)
        return res;
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
  },
  [SyntaxKind.CallSignature]: function* (data) {
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.parameters) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ConstructSignature]: function* (data) {
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.parameters) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.Constructor]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.parameters) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.body) {
      const res = yield data.body;
      if (res)
        return res;
    }
  },
  [SyntaxKind.GetAccessor]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.parameters) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.body) {
      const res = yield data.body;
      if (res)
        return res;
    }
  },
  [SyntaxKind.SetAccessor]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.parameters) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.body) {
      const res = yield data.body;
      if (res)
        return res;
    }
  },
  [SyntaxKind.IndexSignature]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.parameters) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.MethodSignature]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.postfixToken) {
      const res = yield data.postfixToken;
      if (res)
        return res;
    }
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.parameters) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.MethodDeclaration]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.asteriskToken) {
      const res = yield data.asteriskToken;
      if (res)
        return res;
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.postfixToken) {
      const res = yield data.postfixToken;
      if (res)
        return res;
    }
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.parameters) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.body) {
      const res = yield data.body;
      if (res)
        return res;
    }
  },
  [SyntaxKind.PropertySignature]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.postfixToken) {
      const res = yield data.postfixToken;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.initializer) {
      const res = yield data.initializer;
      if (res)
        return res;
    }
  },
  [SyntaxKind.PropertyDeclaration]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.postfixToken) {
      const res = yield data.postfixToken;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.initializer) {
      const res = yield data.initializer;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ClassStaticBlockDeclaration]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.body) {
      const res = yield data.body;
      if (res)
        return res;
    }
  },
  [SyntaxKind.BinaryExpression]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.left) {
      const res = yield data.left;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.operatorToken) {
      const res = yield data.operatorToken;
      if (res)
        return res;
    }
    if (data.right) {
      const res = yield data.right;
      if (res)
        return res;
    }
  },
  [SyntaxKind.PrefixUnaryExpression]: function* (data) {
    if (data.operand) {
      const res = yield data.operand;
      if (res)
        return res;
    }
  },
  [SyntaxKind.PostfixUnaryExpression]: function* (data) {
    if (data.operand) {
      const res = yield data.operand;
      if (res)
        return res;
    }
  },
  [SyntaxKind.YieldExpression]: function* (data) {
    if (data.asteriskToken) {
      const res = yield data.asteriskToken;
      if (res)
        return res;
    }
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ArrowFunction]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.parameters) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.equalsGreaterThanToken) {
      const res = yield data.equalsGreaterThanToken;
      if (res)
        return res;
    }
    if (data.body) {
      const res = yield data.body;
      if (res)
        return res;
    }
  },
  [SyntaxKind.FunctionExpression]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.asteriskToken) {
      const res = yield data.asteriskToken;
      if (res)
        return res;
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.parameters) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.body) {
      const res = yield data.body;
      if (res)
        return res;
    }
  },
  [SyntaxKind.AsExpression]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.SatisfiesExpression]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ConditionalExpression]: function* (data) {
    if (data.condition) {
      const res = yield data.condition;
      if (res)
        return res;
    }
    if (data.questionToken) {
      const res = yield data.questionToken;
      if (res)
        return res;
    }
    if (data.whenTrue) {
      const res = yield data.whenTrue;
      if (res)
        return res;
    }
    if (data.colonToken) {
      const res = yield data.colonToken;
      if (res)
        return res;
    }
    if (data.whenFalse) {
      const res = yield data.whenFalse;
      if (res)
        return res;
    }
  },
  [SyntaxKind.PropertyAccessExpression]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
    if (data.questionDotToken) {
      const res = yield data.questionDotToken;
      if (res)
        return res;
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ElementAccessExpression]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
    if (data.questionDotToken) {
      const res = yield data.questionDotToken;
      if (res)
        return res;
    }
    if (data.argumentExpression) {
      const res = yield data.argumentExpression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.CallExpression]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
    if (data.questionDotToken) {
      const res = yield data.questionDotToken;
      if (res)
        return res;
    }
    if (data.typeArguments) {
      for (const n of data.typeArguments) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.arguments) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.NewExpression]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
    if (data.typeArguments) {
      for (const n of data.typeArguments) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.arguments) {
      for (const n of data.arguments) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.MetaProperty]: function* (data) {
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
  },
  [SyntaxKind.NonNullExpression]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.SpreadElement]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.TemplateExpression]: function* (data) {
    if (data.head) {
      const res = yield data.head;
      if (res)
        return res;
    }
    for (const n of data.templateSpans) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.TemplateSpan]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
    if (data.literal) {
      const res = yield data.literal;
      if (res)
        return res;
    }
  },
  [SyntaxKind.TaggedTemplateExpression]: function* (data) {
    if (data.tag) {
      const res = yield data.tag;
      if (res)
        return res;
    }
    if (data.questionDotToken) {
      const res = yield data.questionDotToken;
      if (res)
        return res;
    }
    if (data.typeArguments) {
      for (const n of data.typeArguments) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.template) {
      const res = yield data.template;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ParenthesizedExpression]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ArrayLiteralExpression]: function* (data) {
    for (const n of data.elements) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ObjectLiteralExpression]: function* (data) {
    for (const n of data.properties) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.SpreadAssignment]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.PropertyAssignment]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.postfixToken) {
      const res = yield data.postfixToken;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.initializer) {
      const res = yield data.initializer;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ShorthandPropertyAssignment]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.postfixToken) {
      const res = yield data.postfixToken;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.equalsToken) {
      const res = yield data.equalsToken;
      if (res)
        return res;
    }
    if (data.objectAssignmentInitializer) {
      const res = yield data.objectAssignmentInitializer;
      if (res)
        return res;
    }
  },
  [SyntaxKind.DeleteExpression]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.TypeOfExpression]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.VoidExpression]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.AwaitExpression]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.TypeAssertionExpression]: function* (data) {
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.UnionType]: function* (data) {
    for (const n of data.types) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.IntersectionType]: function* (data) {
    for (const n of data.types) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ConditionalType]: function* (data) {
    if (data.checkType) {
      const res = yield data.checkType;
      if (res)
        return res;
    }
    if (data.extendsType) {
      const res = yield data.extendsType;
      if (res)
        return res;
    }
    if (data.trueType) {
      const res = yield data.trueType;
      if (res)
        return res;
    }
    if (data.falseType) {
      const res = yield data.falseType;
      if (res)
        return res;
    }
  },
  [SyntaxKind.TypeOperator]: function* (data) {
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.InferType]: function* (data) {
    if (data.typeParameter) {
      const res = yield data.typeParameter;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ArrayType]: function* (data) {
    if (data.elementType) {
      const res = yield data.elementType;
      if (res)
        return res;
    }
  },
  [SyntaxKind.IndexedAccessType]: function* (data) {
    if (data.objectType) {
      const res = yield data.objectType;
      if (res)
        return res;
    }
    if (data.indexType) {
      const res = yield data.indexType;
      if (res)
        return res;
    }
  },
  [SyntaxKind.TypeReference]: function* (data) {
    if (data.typeName) {
      const res = yield data.typeName;
      if (res)
        return res;
    }
    if (data.typeArguments) {
      for (const n of data.typeArguments) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.ExpressionWithTypeArguments]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
    if (data.typeArguments) {
      for (const n of data.typeArguments) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.LiteralType]: function* (data) {
    if (data.literal) {
      const res = yield data.literal;
      if (res)
        return res;
    }
  },
  [SyntaxKind.TypePredicate]: function* (data) {
    if (data.assertsModifier) {
      const res = yield data.assertsModifier;
      if (res)
        return res;
    }
    if (data.parameterName) {
      const res = yield data.parameterName;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ImportAttribute]: function* (data) {
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.value) {
      const res = yield data.value;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ImportAttributes]: function* (data) {
    for (const n of data.attributes) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.TypeQuery]: function* (data) {
    if (data.exprName) {
      const res = yield data.exprName;
      if (res)
        return res;
    }
    if (data.typeArguments) {
      for (const n of data.typeArguments) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.MappedType]: function* (data) {
    if (data.readonlyToken) {
      const res = yield data.readonlyToken;
      if (res)
        return res;
    }
    if (data.typeParameter) {
      const res = yield data.typeParameter;
      if (res)
        return res;
    }
    if (data.nameType) {
      const res = yield data.nameType;
      if (res)
        return res;
    }
    if (data.questionToken) {
      const res = yield data.questionToken;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.members) {
      for (const n of data.members) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.TypeLiteral]: function* (data) {
    for (const n of data.members) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.TupleType]: function* (data) {
    for (const n of data.elements) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.NamedTupleMember]: function* (data) {
    if (data.dotDotDotToken) {
      const res = yield data.dotDotDotToken;
      if (res)
        return res;
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.questionToken) {
      const res = yield data.questionToken;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.OptionalType]: function* (data) {
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.RestType]: function* (data) {
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ParenthesizedType]: function* (data) {
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.FunctionType]: function* (data) {
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.parameters) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ConstructorType]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.parameters) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.TemplateLiteralType]: function* (data) {
    if (data.head) {
      const res = yield data.head;
      if (res)
        return res;
    }
    for (const n of data.templateSpans) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.TemplateLiteralTypeSpan]: function* (data) {
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
    if (data.literal) {
      const res = yield data.literal;
      if (res)
        return res;
    }
  },
  [SyntaxKind.SyntheticExpression]: function* (data) {
    if (data.tupleNameSource) {
      const res = yield data.tupleNameSource;
      if (res)
        return res;
    }
  },
  [SyntaxKind.PartiallyEmittedExpression]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JsxElement]: function* (data) {
    if (data.openingElement) {
      const res = yield data.openingElement;
      if (res)
        return res;
    }
    for (const n of data.children) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.closingElement) {
      const res = yield data.closingElement;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JsxAttributes]: function* (data) {
    for (const n of data.properties) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JsxNamespacedName]: function* (data) {
    if (data.namespace) {
      const res = yield data.namespace;
      if (res)
        return res;
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JsxOpeningElement]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.typeArguments) {
      for (const n of data.typeArguments) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.attributes) {
      const res = yield data.attributes;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JsxSelfClosingElement]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.typeArguments) {
      for (const n of data.typeArguments) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.attributes) {
      const res = yield data.attributes;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JsxFragment]: function* (data) {
    if (data.openingFragment) {
      const res = yield data.openingFragment;
      if (res)
        return res;
    }
    for (const n of data.children) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.closingFragment) {
      const res = yield data.closingFragment;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JsxAttribute]: function* (data) {
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.initializer) {
      const res = yield data.initializer;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JsxSpreadAttribute]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JsxClosingElement]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JsxExpression]: function* (data) {
    if (data.dotDotDotToken) {
      const res = yield data.dotDotDotToken;
      if (res)
        return res;
    }
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
  },
  [SyntaxKind.SyntaxList]: function* (data) {
    for (const n of data.children) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JSDoc]: function* (data) {
    for (const n of data.comment) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.tags) {
      for (const n of data.tags) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocTypeExpression]: function* (data) {
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JSDocNonNullableType]: function* (data) {
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JSDocNullableType]: function* (data) {
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JSDocVariadicType]: function* (data) {
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JSDocOptionalType]: function* (data) {
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JSDocTypeTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.typeExpression) {
      const res = yield data.typeExpression;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocUnknownTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocTemplateTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.constraint) {
      const res = yield data.constraint;
      if (res)
        return res;
    }
    for (const n of data.typeParameters) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocReturnTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.typeExpression) {
      const res = yield data.typeExpression;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocPublicTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocPrivateTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocProtectedTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocReadonlyTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocOverrideTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocDeprecatedTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocSeeTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.nameExpression) {
      const res = yield data.nameExpression;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocImplementsTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.className) {
      const res = yield data.className;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocAugmentsTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.className) {
      const res = yield data.className;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocSatisfiesTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.typeExpression) {
      const res = yield data.typeExpression;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocThrowsTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.typeExpression) {
      const res = yield data.typeExpression;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocThisTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.typeExpression) {
      const res = yield data.typeExpression;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocImportTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.importClause) {
      const res = yield data.importClause;
      if (res)
        return res;
    }
    if (data.moduleSpecifier) {
      const res = yield data.moduleSpecifier;
      if (res)
        return res;
    }
    if (data.attributes) {
      const res = yield data.attributes;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocCallbackTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.typeExpression) {
      const res = yield data.typeExpression;
      if (res)
        return res;
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocOverloadTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.typeExpression) {
      const res = yield data.typeExpression;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocTypedefTag]: function* (data) {
    if (data.tagName) {
      const res = yield data.tagName;
      if (res)
        return res;
    }
    if (data.typeExpression) {
      const res = yield data.typeExpression;
      if (res)
        return res;
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.comment) {
      for (const n of data.comment) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.JSDocSignature]: function* (data) {
    if (data.typeParameters) {
      for (const n of data.typeParameters) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    for (const n of data.parameters) {
      const res = yield n;
      if (res)
        return res;
    }
    if (data.type) {
      const res = yield data.type;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JSDocNameReference]: function* (data) {
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ModuleDeclaration]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.attributes) {
      const res = yield data.attributes;
      if (res)
        return res;
    }
    if (data.body) {
      const res = yield data.body;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ImportEqualsDeclaration]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.moduleReference) {
      const res = yield data.moduleReference;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ExportDeclaration]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.exportClause) {
      const res = yield data.exportClause;
      if (res)
        return res;
    }
    if (data.moduleSpecifier) {
      const res = yield data.moduleSpecifier;
      if (res)
        return res;
    }
    if (data.attributes) {
      const res = yield data.attributes;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ImportType]: function* (data) {
    if (data.argument) {
      const res = yield data.argument;
      if (res)
        return res;
    }
    if (data.attributes) {
      const res = yield data.attributes;
      if (res)
        return res;
    }
    if (data.qualifier) {
      const res = yield data.qualifier;
      if (res)
        return res;
    }
    if (data.typeArguments) {
      for (const n of data.typeArguments) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.ImportClause]: function* (data) {
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.namedBindings) {
      const res = yield data.namedBindings;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ImportSpecifier]: function* (data) {
    if (data.propertyName) {
      const res = yield data.propertyName;
      if (res)
        return res;
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JSDocLink]: function* (data) {
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JSDocLinkPlain]: function* (data) {
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JSDocLinkCode]: function* (data) {
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
  },
  [SyntaxKind.TypeParameter]: function* (data) {
    if (data.modifiers) {
      for (const n of data.modifiers) {
        const res = yield n;
        if (res)
          return res;
      }
    }
    if (data.name) {
      const res = yield data.name;
      if (res)
        return res;
    }
    if (data.constraint) {
      const res = yield data.constraint;
      if (res)
        return res;
    }
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
    if (data.defaultType) {
      const res = yield data.defaultType;
      if (res)
        return res;
    }
  },
  [SyntaxKind.SyntheticReferenceExpression]: function* (data) {
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
    if (data.thisArg) {
      const res = yield data.thisArg;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JSDocTypeLiteral]: function* (data) {
    if (data.jsdocPropertyTags) {
      for (const n of data.jsdocPropertyTags) {
        const res = yield n;
        if (res)
          return res;
      }
    }
  },
  [SyntaxKind.ForInStatement]: function* (data) {
    if (data.awaitModifier) {
      const res = yield data.awaitModifier;
      if (res)
        return res;
    }
    if (data.initializer) {
      const res = yield data.initializer;
      if (res)
        return res;
    }
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
    if (data.statement) {
      const res = yield data.statement;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ForOfStatement]: function* (data) {
    if (data.awaitModifier) {
      const res = yield data.awaitModifier;
      if (res)
        return res;
    }
    if (data.initializer) {
      const res = yield data.initializer;
      if (res)
        return res;
    }
    if (data.expression) {
      const res = yield data.expression;
      if (res)
        return res;
    }
    if (data.statement) {
      const res = yield data.statement;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ObjectBindingPattern]: function* (data) {
    for (const n of data.elements) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.ArrayBindingPattern]: function* (data) {
    for (const n of data.elements) {
      const res = yield n;
      if (res)
        return res;
    }
  },
  [SyntaxKind.JSDocParameterTag]: yieldEachChildOfJSDocParameterOrPropertyTag,
  [SyntaxKind.JSDocPropertyTag]: yieldEachChildOfJSDocParameterOrPropertyTag,
  [SyntaxKind.SourceFile]: function* (data) {
    for (const n of data.statements) {
      const res2 = yield n;
      if (res2)
        return res2;
    }
    const res = yield data.endOfFileToken;
    if (res)
      return res;
  }
};
function visitNode2(cbNode, node) {
  return node ? cbNode(node) : void 0;
}
function visitNodes2(cbNode, cbNodes, nodes) {
  if (!nodes)
    return void 0;
  if (cbNodes)
    return cbNodes(nodes);
  for (const node of nodes) {
    const result = cbNode(node);
    if (result)
      return result;
  }
  return void 0;
}
function createToken(kind) {
  return new NodeObject(kind, void 0);
}
function createQualifiedName(left, right) {
  return new NodeObject(SyntaxKind.QualifiedName, {
    left,
    right
  });
}
function createComputedPropertyName(expression) {
  return new NodeObject(SyntaxKind.ComputedPropertyName, {
    expression
  });
}
function createDecorator(expression) {
  return new NodeObject(SyntaxKind.Decorator, {
    expression
  });
}
function createIfStatement(expression, thenStatement, elseStatement) {
  return new NodeObject(SyntaxKind.IfStatement, {
    expression,
    thenStatement,
    elseStatement
  });
}
function createDoStatement(statement, expression) {
  return new NodeObject(SyntaxKind.DoStatement, {
    statement,
    expression
  });
}
function createWhileStatement(expression, statement) {
  return new NodeObject(SyntaxKind.WhileStatement, {
    expression,
    statement
  });
}
function createForStatement(initializer, condition, incrementor, statement) {
  return new NodeObject(SyntaxKind.ForStatement, {
    initializer,
    condition,
    incrementor,
    statement
  });
}
function createBreakStatement(label) {
  return new NodeObject(SyntaxKind.BreakStatement, {
    label
  });
}
function createContinueStatement(label) {
  return new NodeObject(SyntaxKind.ContinueStatement, {
    label
  });
}
function createReturnStatement(expression) {
  return new NodeObject(SyntaxKind.ReturnStatement, {
    expression
  });
}
function createWithStatement(expression, statement) {
  return new NodeObject(SyntaxKind.WithStatement, {
    expression,
    statement
  });
}
function createSwitchStatement(expression, caseBlock) {
  return new NodeObject(SyntaxKind.SwitchStatement, {
    expression,
    caseBlock
  });
}
function createCaseBlock(clauses) {
  return new NodeObject(SyntaxKind.CaseBlock, {
    clauses: createNodeArray(clauses)
  });
}
function createCaseClause(expression, statements) {
  return new NodeObject(SyntaxKind.CaseClause, {
    expression,
    statements: createNodeArray(statements)
  });
}
function createDefaultClause(statements) {
  return new NodeObject(SyntaxKind.DefaultClause, {
    statements: createNodeArray(statements)
  });
}
function createThrowStatement(expression) {
  return new NodeObject(SyntaxKind.ThrowStatement, {
    expression
  });
}
function createTryStatement(tryBlock, catchClause, finallyBlock) {
  return new NodeObject(SyntaxKind.TryStatement, {
    tryBlock,
    catchClause,
    finallyBlock
  });
}
function createCatchClause(variableDeclaration, block) {
  return new NodeObject(SyntaxKind.CatchClause, {
    variableDeclaration,
    block
  });
}
function createLabeledStatement(label, statement) {
  return new NodeObject(SyntaxKind.LabeledStatement, {
    label,
    statement
  });
}
function createExpressionStatement(expression) {
  return new NodeObject(SyntaxKind.ExpressionStatement, {
    expression
  });
}
function createBlock(statements, multiLine = false) {
  return new NodeObject(SyntaxKind.Block, {
    statements: createNodeArray(statements),
    multiLine
  });
}
function createVariableStatement(modifiers, declarationList) {
  return new NodeObject(SyntaxKind.VariableStatement, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    declarationList
  });
}
function createVariableDeclaration(name, exclamationToken, type, initializer) {
  return new NodeObject(SyntaxKind.VariableDeclaration, {
    name,
    exclamationToken,
    type,
    initializer
  });
}
function createVariableDeclarationList(declarations, flags) {
  const node = new NodeObject(SyntaxKind.VariableDeclarationList, {
    declarations: createNodeArray(declarations)
  });
  node.flags = flags | NodeFlags.Synthesized;
  return node;
}
function createParameterDeclaration(modifiers, dotDotDotToken, name, questionToken, type, initializer) {
  return new NodeObject(SyntaxKind.Parameter, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    dotDotDotToken,
    name,
    questionToken,
    type,
    initializer
  });
}
function createBindingElement(dotDotDotToken, propertyName, name, initializer) {
  return new NodeObject(SyntaxKind.BindingElement, {
    dotDotDotToken,
    propertyName,
    name,
    initializer
  });
}
function createMissingDeclaration(modifiers) {
  return new NodeObject(SyntaxKind.MissingDeclaration, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0
  });
}
function createFunctionDeclaration(modifiers, asteriskToken, name, typeParameters, parameters, type, body) {
  return new NodeObject(SyntaxKind.FunctionDeclaration, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    asteriskToken,
    name,
    typeParameters: typeParameters ? createNodeArray(typeParameters) : void 0,
    parameters: createNodeArray(parameters),
    type,
    body
  });
}
function createClassDeclaration(modifiers, name, typeParameters, heritageClauses, members) {
  return new NodeObject(SyntaxKind.ClassDeclaration, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    name,
    typeParameters: typeParameters ? createNodeArray(typeParameters) : void 0,
    heritageClauses: heritageClauses ? createNodeArray(heritageClauses) : void 0,
    members: createNodeArray(members)
  });
}
function createClassExpression(modifiers, name, typeParameters, heritageClauses, members) {
  return new NodeObject(SyntaxKind.ClassExpression, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    name,
    typeParameters: typeParameters ? createNodeArray(typeParameters) : void 0,
    heritageClauses: heritageClauses ? createNodeArray(heritageClauses) : void 0,
    members: createNodeArray(members)
  });
}
function createHeritageClause(token, types) {
  return new NodeObject(SyntaxKind.HeritageClause, {
    token,
    types: createNodeArray(types)
  });
}
function createInterfaceDeclaration(modifiers, name, typeParameters, heritageClauses, members) {
  return new NodeObject(SyntaxKind.InterfaceDeclaration, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    name,
    typeParameters: typeParameters ? createNodeArray(typeParameters) : void 0,
    heritageClauses: heritageClauses ? createNodeArray(heritageClauses) : void 0,
    members: createNodeArray(members)
  });
}
function createTypeAliasDeclaration(modifiers, name, typeParameters, type) {
  return new NodeObject(SyntaxKind.TypeAliasDeclaration, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    name,
    typeParameters: typeParameters ? createNodeArray(typeParameters) : void 0,
    type
  });
}
function createEnumMember(name, initializer) {
  return new NodeObject(SyntaxKind.EnumMember, {
    name,
    initializer
  });
}
function createEnumDeclaration(modifiers, name, members) {
  return new NodeObject(SyntaxKind.EnumDeclaration, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    name,
    members: createNodeArray(members)
  });
}
function createModuleBlock(statements) {
  return new NodeObject(SyntaxKind.ModuleBlock, {
    statements: createNodeArray(statements)
  });
}
function createImportDeclaration(modifiers, importClause, moduleSpecifier, attributes) {
  return new NodeObject(SyntaxKind.ImportDeclaration, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    importClause,
    moduleSpecifier,
    attributes
  });
}
function createExternalModuleReference(expression) {
  return new NodeObject(SyntaxKind.ExternalModuleReference, {
    expression
  });
}
function createNamespaceImport(name) {
  return new NodeObject(SyntaxKind.NamespaceImport, {
    name
  });
}
function createNamedImports(elements) {
  return new NodeObject(SyntaxKind.NamedImports, {
    elements: createNodeArray(elements)
  });
}
function createExportAssignment(modifiers, isExportEquals = false, type, expression) {
  return new NodeObject(SyntaxKind.ExportAssignment, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    isExportEquals,
    type,
    expression
  });
}
function createNamespaceExportDeclaration(modifiers, name) {
  return new NodeObject(SyntaxKind.NamespaceExportDeclaration, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    name
  });
}
function createNamespaceExport(name) {
  return new NodeObject(SyntaxKind.NamespaceExport, {
    name
  });
}
function createNamedExports(elements) {
  return new NodeObject(SyntaxKind.NamedExports, {
    elements: createNodeArray(elements)
  });
}
function createExportSpecifier(isTypeOnly = false, propertyName, name) {
  return new NodeObject(SyntaxKind.ExportSpecifier, {
    isTypeOnly,
    propertyName,
    name
  });
}
function createCallSignatureDeclaration(typeParameters, parameters, type) {
  return new NodeObject(SyntaxKind.CallSignature, {
    typeParameters: typeParameters ? createNodeArray(typeParameters) : void 0,
    parameters: createNodeArray(parameters),
    type
  });
}
function createConstructSignatureDeclaration(typeParameters, parameters, type) {
  return new NodeObject(SyntaxKind.ConstructSignature, {
    typeParameters: typeParameters ? createNodeArray(typeParameters) : void 0,
    parameters: createNodeArray(parameters),
    type
  });
}
function createConstructorDeclaration(modifiers, typeParameters, parameters, type, body) {
  return new NodeObject(SyntaxKind.Constructor, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    typeParameters: typeParameters ? createNodeArray(typeParameters) : void 0,
    parameters: createNodeArray(parameters),
    type,
    body
  });
}
function createGetAccessorDeclaration(modifiers, name, typeParameters, parameters, type, body) {
  return new NodeObject(SyntaxKind.GetAccessor, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    name,
    typeParameters: typeParameters ? createNodeArray(typeParameters) : void 0,
    parameters: createNodeArray(parameters),
    type,
    body
  });
}
function createSetAccessorDeclaration(modifiers, name, typeParameters, parameters, type, body) {
  return new NodeObject(SyntaxKind.SetAccessor, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    name,
    typeParameters: typeParameters ? createNodeArray(typeParameters) : void 0,
    parameters: createNodeArray(parameters),
    type,
    body
  });
}
function createIndexSignatureDeclaration(modifiers, parameters, type) {
  return new NodeObject(SyntaxKind.IndexSignature, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    parameters: createNodeArray(parameters),
    type
  });
}
function createMethodSignatureDeclaration(modifiers, name, postfixToken, typeParameters, parameters, type) {
  return new NodeObject(SyntaxKind.MethodSignature, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    name,
    postfixToken,
    typeParameters: typeParameters ? createNodeArray(typeParameters) : void 0,
    parameters: createNodeArray(parameters),
    type
  });
}
function createMethodDeclaration(modifiers, asteriskToken, name, postfixToken, typeParameters, parameters, type, body) {
  return new NodeObject(SyntaxKind.MethodDeclaration, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    asteriskToken,
    name,
    postfixToken,
    typeParameters: typeParameters ? createNodeArray(typeParameters) : void 0,
    parameters: createNodeArray(parameters),
    type,
    body
  });
}
function createPropertySignatureDeclaration(modifiers, name, postfixToken, type, initializer) {
  return new NodeObject(SyntaxKind.PropertySignature, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    name,
    postfixToken,
    type,
    initializer
  });
}
function createPropertyDeclaration(modifiers, name, postfixToken, type, initializer) {
  return new NodeObject(SyntaxKind.PropertyDeclaration, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    name,
    postfixToken,
    type,
    initializer
  });
}
function createClassStaticBlockDeclaration(modifiers, body) {
  return new NodeObject(SyntaxKind.ClassStaticBlockDeclaration, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    body
  });
}
function createBinaryExpression(modifiers, left, type, operatorToken, right) {
  return new NodeObject(SyntaxKind.BinaryExpression, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    left,
    type,
    operatorToken,
    right
  });
}
function createPrefixUnaryExpression(operator, operand) {
  return new NodeObject(SyntaxKind.PrefixUnaryExpression, {
    operator,
    operand
  });
}
function createPostfixUnaryExpression(operand, operator) {
  return new NodeObject(SyntaxKind.PostfixUnaryExpression, {
    operand,
    operator
  });
}
function createYieldExpression(asteriskToken, expression) {
  return new NodeObject(SyntaxKind.YieldExpression, {
    asteriskToken,
    expression
  });
}
function createArrowFunction(modifiers, typeParameters, parameters, type, equalsGreaterThanToken = createToken(SyntaxKind.EqualsGreaterThanToken), body) {
  return new NodeObject(SyntaxKind.ArrowFunction, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    typeParameters: typeParameters ? createNodeArray(typeParameters) : void 0,
    parameters: createNodeArray(parameters),
    type,
    equalsGreaterThanToken,
    body
  });
}
function createFunctionExpression(modifiers, asteriskToken, name, typeParameters, parameters, type, body) {
  return new NodeObject(SyntaxKind.FunctionExpression, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    asteriskToken,
    name,
    typeParameters: typeParameters ? createNodeArray(typeParameters) : void 0,
    parameters: createNodeArray(parameters),
    type,
    body
  });
}
function createAsExpression(expression, type) {
  return new NodeObject(SyntaxKind.AsExpression, {
    expression,
    type
  });
}
function createSatisfiesExpression(expression, type) {
  return new NodeObject(SyntaxKind.SatisfiesExpression, {
    expression,
    type
  });
}
function createConditionalExpression(condition, questionToken, whenTrue, colonToken, whenFalse) {
  return new NodeObject(SyntaxKind.ConditionalExpression, {
    condition,
    questionToken,
    whenTrue,
    colonToken,
    whenFalse
  });
}
function createPropertyAccessExpression(expression, questionDotToken, name, flags) {
  const node = new NodeObject(SyntaxKind.PropertyAccessExpression, {
    expression,
    questionDotToken,
    name
  });
  node.flags = flags | NodeFlags.Synthesized;
  return node;
}
function createElementAccessExpression(expression, questionDotToken, argumentExpression, flags) {
  const node = new NodeObject(SyntaxKind.ElementAccessExpression, {
    expression,
    questionDotToken,
    argumentExpression
  });
  node.flags = flags | NodeFlags.Synthesized;
  return node;
}
function createCallExpression(expression, questionDotToken, typeArguments, arguments_, flags) {
  const node = new NodeObject(SyntaxKind.CallExpression, {
    expression,
    questionDotToken,
    typeArguments: typeArguments ? createNodeArray(typeArguments) : void 0,
    arguments: createNodeArray(arguments_)
  });
  node.flags = flags | NodeFlags.Synthesized;
  return node;
}
function createNewExpression(expression, typeArguments, arguments_) {
  return new NodeObject(SyntaxKind.NewExpression, {
    expression,
    typeArguments: typeArguments ? createNodeArray(typeArguments) : void 0,
    arguments: arguments_ ? createNodeArray(arguments_) : void 0
  });
}
function createMetaProperty(keywordToken, name) {
  return new NodeObject(SyntaxKind.MetaProperty, {
    keywordToken,
    name
  });
}
function createNonNullExpression(expression, flags) {
  const node = new NodeObject(SyntaxKind.NonNullExpression, {
    expression
  });
  node.flags = flags | NodeFlags.Synthesized;
  return node;
}
function createSpreadElement(expression) {
  return new NodeObject(SyntaxKind.SpreadElement, {
    expression
  });
}
function createTemplateExpression(head, templateSpans) {
  return new NodeObject(SyntaxKind.TemplateExpression, {
    head,
    templateSpans: createNodeArray(templateSpans)
  });
}
function createTemplateSpan(expression, literal) {
  return new NodeObject(SyntaxKind.TemplateSpan, {
    expression,
    literal
  });
}
function createTaggedTemplateExpression(tag, questionDotToken, typeArguments, template, flags) {
  const node = new NodeObject(SyntaxKind.TaggedTemplateExpression, {
    tag,
    questionDotToken,
    typeArguments: typeArguments ? createNodeArray(typeArguments) : void 0,
    template
  });
  node.flags = flags | NodeFlags.Synthesized;
  return node;
}
function createParenthesizedExpression(expression) {
  return new NodeObject(SyntaxKind.ParenthesizedExpression, {
    expression
  });
}
function createArrayLiteralExpression(elements, multiLine = false) {
  return new NodeObject(SyntaxKind.ArrayLiteralExpression, {
    elements: createNodeArray(elements),
    multiLine
  });
}
function createObjectLiteralExpression(properties, multiLine = false) {
  return new NodeObject(SyntaxKind.ObjectLiteralExpression, {
    properties: createNodeArray(properties),
    multiLine
  });
}
function createSpreadAssignment(expression) {
  return new NodeObject(SyntaxKind.SpreadAssignment, {
    expression
  });
}
function createPropertyAssignment(modifiers, name, postfixToken, type, initializer) {
  return new NodeObject(SyntaxKind.PropertyAssignment, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    name,
    postfixToken,
    type,
    initializer
  });
}
function createShorthandPropertyAssignment(modifiers, name, postfixToken, type, equalsToken, objectAssignmentInitializer) {
  return new NodeObject(SyntaxKind.ShorthandPropertyAssignment, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    name,
    postfixToken,
    type,
    equalsToken,
    objectAssignmentInitializer
  });
}
function createDeleteExpression(expression) {
  return new NodeObject(SyntaxKind.DeleteExpression, {
    expression
  });
}
function createTypeOfExpression(expression) {
  return new NodeObject(SyntaxKind.TypeOfExpression, {
    expression
  });
}
function createVoidExpression(expression) {
  return new NodeObject(SyntaxKind.VoidExpression, {
    expression
  });
}
function createAwaitExpression(expression) {
  return new NodeObject(SyntaxKind.AwaitExpression, {
    expression
  });
}
function createTypeAssertion(type, expression) {
  return new NodeObject(SyntaxKind.TypeAssertionExpression, {
    type,
    expression
  });
}
function createUnionTypeNode(types) {
  return new NodeObject(SyntaxKind.UnionType, {
    types: createNodeArray(types)
  });
}
function createIntersectionTypeNode(types) {
  return new NodeObject(SyntaxKind.IntersectionType, {
    types: createNodeArray(types)
  });
}
function createConditionalTypeNode(checkType, extendsType, trueType, falseType) {
  return new NodeObject(SyntaxKind.ConditionalType, {
    checkType,
    extendsType,
    trueType,
    falseType
  });
}
function createTypeOperatorNode(operator, type) {
  return new NodeObject(SyntaxKind.TypeOperator, {
    operator,
    type
  });
}
function createInferTypeNode(typeParameter) {
  return new NodeObject(SyntaxKind.InferType, {
    typeParameter
  });
}
function createArrayTypeNode(elementType) {
  return new NodeObject(SyntaxKind.ArrayType, {
    elementType
  });
}
function createIndexedAccessTypeNode(objectType, indexType) {
  return new NodeObject(SyntaxKind.IndexedAccessType, {
    objectType,
    indexType
  });
}
function createTypeReferenceNode(typeName, typeArguments) {
  return new NodeObject(SyntaxKind.TypeReference, {
    typeName,
    typeArguments: typeArguments ? createNodeArray(typeArguments) : void 0
  });
}
function createExpressionWithTypeArguments(expression, typeArguments) {
  return new NodeObject(SyntaxKind.ExpressionWithTypeArguments, {
    expression,
    typeArguments: typeArguments ? createNodeArray(typeArguments) : void 0
  });
}
function createLiteralTypeNode(literal) {
  return new NodeObject(SyntaxKind.LiteralType, {
    literal
  });
}
function createTypePredicateNode(assertsModifier, parameterName, type) {
  return new NodeObject(SyntaxKind.TypePredicate, {
    assertsModifier,
    parameterName,
    type
  });
}
function createImportAttribute(name, value) {
  return new NodeObject(SyntaxKind.ImportAttribute, {
    name,
    value
  });
}
function createImportAttributes(token, attributes, multiLine = false) {
  return new NodeObject(SyntaxKind.ImportAttributes, {
    token,
    attributes: createNodeArray(attributes),
    multiLine
  });
}
function createTypeQueryNode(exprName, typeArguments) {
  return new NodeObject(SyntaxKind.TypeQuery, {
    exprName,
    typeArguments: typeArguments ? createNodeArray(typeArguments) : void 0
  });
}
function createMappedTypeNode(readonlyToken, typeParameter, nameType, questionToken, type, members) {
  return new NodeObject(SyntaxKind.MappedType, {
    readonlyToken,
    typeParameter,
    nameType,
    questionToken,
    type,
    members: members ? createNodeArray(members) : void 0
  });
}
function createTypeLiteralNode(members) {
  return new NodeObject(SyntaxKind.TypeLiteral, {
    members: createNodeArray(members)
  });
}
function createTupleTypeNode(elements) {
  return new NodeObject(SyntaxKind.TupleType, {
    elements: createNodeArray(elements)
  });
}
function createNamedTupleMember(dotDotDotToken, name, questionToken, type) {
  return new NodeObject(SyntaxKind.NamedTupleMember, {
    dotDotDotToken,
    name,
    questionToken,
    type
  });
}
function createOptionalTypeNode(type) {
  return new NodeObject(SyntaxKind.OptionalType, {
    type
  });
}
function createRestTypeNode(type) {
  return new NodeObject(SyntaxKind.RestType, {
    type
  });
}
function createParenthesizedTypeNode(type) {
  return new NodeObject(SyntaxKind.ParenthesizedType, {
    type
  });
}
function createFunctionTypeNode(typeParameters, parameters, type) {
  return new NodeObject(SyntaxKind.FunctionType, {
    typeParameters: typeParameters ? createNodeArray(typeParameters) : void 0,
    parameters: createNodeArray(parameters),
    type
  });
}
function createConstructorTypeNode(modifiers, typeParameters, parameters, type) {
  return new NodeObject(SyntaxKind.ConstructorType, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    typeParameters: typeParameters ? createNodeArray(typeParameters) : void 0,
    parameters: createNodeArray(parameters),
    type
  });
}
function createTemplateLiteralTypeNode(head, templateSpans) {
  return new NodeObject(SyntaxKind.TemplateLiteralType, {
    head,
    templateSpans: createNodeArray(templateSpans)
  });
}
function createTemplateLiteralTypeSpan(type, literal) {
  return new NodeObject(SyntaxKind.TemplateLiteralTypeSpan, {
    type,
    literal
  });
}
function createSyntheticExpression(type, isSpread = false, tupleNameSource) {
  return new NodeObject(SyntaxKind.SyntheticExpression, {
    type,
    isSpread,
    tupleNameSource
  });
}
function createPartiallyEmittedExpression(expression) {
  return new NodeObject(SyntaxKind.PartiallyEmittedExpression, {
    expression
  });
}
function createJsxElement(openingElement, children, closingElement) {
  return new NodeObject(SyntaxKind.JsxElement, {
    openingElement,
    children: createNodeArray(children),
    closingElement
  });
}
function createJsxAttributes(properties) {
  return new NodeObject(SyntaxKind.JsxAttributes, {
    properties: createNodeArray(properties)
  });
}
function createJsxNamespacedName(namespace, name) {
  return new NodeObject(SyntaxKind.JsxNamespacedName, {
    namespace,
    name
  });
}
function createJsxOpeningElement(tagName, typeArguments, attributes) {
  return new NodeObject(SyntaxKind.JsxOpeningElement, {
    tagName,
    typeArguments: typeArguments ? createNodeArray(typeArguments) : void 0,
    attributes
  });
}
function createJsxSelfClosingElement(tagName, typeArguments, attributes) {
  return new NodeObject(SyntaxKind.JsxSelfClosingElement, {
    tagName,
    typeArguments: typeArguments ? createNodeArray(typeArguments) : void 0,
    attributes
  });
}
function createJsxFragment(openingFragment, children, closingFragment) {
  return new NodeObject(SyntaxKind.JsxFragment, {
    openingFragment,
    children: createNodeArray(children),
    closingFragment
  });
}
function createJsxAttribute(name, initializer) {
  return new NodeObject(SyntaxKind.JsxAttribute, {
    name,
    initializer
  });
}
function createJsxSpreadAttribute(expression) {
  return new NodeObject(SyntaxKind.JsxSpreadAttribute, {
    expression
  });
}
function createJsxClosingElement(tagName) {
  return new NodeObject(SyntaxKind.JsxClosingElement, {
    tagName
  });
}
function createJsxExpression(dotDotDotToken, expression) {
  return new NodeObject(SyntaxKind.JsxExpression, {
    dotDotDotToken,
    expression
  });
}
function createSyntaxList(children) {
  return new NodeObject(SyntaxKind.SyntaxList, {
    children
  });
}
function createJSDoc(comment, tags) {
  return new NodeObject(SyntaxKind.JSDoc, {
    comment: createNodeArray(comment),
    tags: tags ? createNodeArray(tags) : void 0
  });
}
function createJSDocTypeExpression(type) {
  return new NodeObject(SyntaxKind.JSDocTypeExpression, {
    type
  });
}
function createJSDocNonNullableType(type) {
  return new NodeObject(SyntaxKind.JSDocNonNullableType, {
    type
  });
}
function createJSDocNullableType(type) {
  return new NodeObject(SyntaxKind.JSDocNullableType, {
    type
  });
}
function createJSDocVariadicType(type) {
  return new NodeObject(SyntaxKind.JSDocVariadicType, {
    type
  });
}
function createJSDocOptionalType(type) {
  return new NodeObject(SyntaxKind.JSDocOptionalType, {
    type
  });
}
function createJSDocTypeTag(tagName, typeExpression, comment) {
  return new NodeObject(SyntaxKind.JSDocTypeTag, {
    tagName,
    typeExpression,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocUnknownTag(tagName, comment) {
  return new NodeObject(SyntaxKind.JSDocUnknownTag, {
    tagName,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocTemplateTag(tagName, constraint, typeParameters, comment) {
  return new NodeObject(SyntaxKind.JSDocTemplateTag, {
    tagName,
    constraint,
    typeParameters: createNodeArray(typeParameters),
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocReturnTag(tagName, typeExpression, comment) {
  return new NodeObject(SyntaxKind.JSDocReturnTag, {
    tagName,
    typeExpression,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocPublicTag(tagName, comment) {
  return new NodeObject(SyntaxKind.JSDocPublicTag, {
    tagName,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocPrivateTag(tagName, comment) {
  return new NodeObject(SyntaxKind.JSDocPrivateTag, {
    tagName,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocProtectedTag(tagName, comment) {
  return new NodeObject(SyntaxKind.JSDocProtectedTag, {
    tagName,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocReadonlyTag(tagName, comment) {
  return new NodeObject(SyntaxKind.JSDocReadonlyTag, {
    tagName,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocOverrideTag(tagName, comment) {
  return new NodeObject(SyntaxKind.JSDocOverrideTag, {
    tagName,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocDeprecatedTag(tagName, comment) {
  return new NodeObject(SyntaxKind.JSDocDeprecatedTag, {
    tagName,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocSeeTag(tagName, nameExpression, comment) {
  return new NodeObject(SyntaxKind.JSDocSeeTag, {
    tagName,
    nameExpression,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocImplementsTag(tagName, className, comment) {
  return new NodeObject(SyntaxKind.JSDocImplementsTag, {
    tagName,
    className,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocAugmentsTag(tagName, className, comment) {
  return new NodeObject(SyntaxKind.JSDocAugmentsTag, {
    tagName,
    className,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocSatisfiesTag(tagName, typeExpression, comment) {
  return new NodeObject(SyntaxKind.JSDocSatisfiesTag, {
    tagName,
    typeExpression,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocThrowsTag(tagName, typeExpression, comment) {
  return new NodeObject(SyntaxKind.JSDocThrowsTag, {
    tagName,
    typeExpression,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocThisTag(tagName, typeExpression, comment) {
  return new NodeObject(SyntaxKind.JSDocThisTag, {
    tagName,
    typeExpression,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocImportTag(tagName, importClause, moduleSpecifier, attributes, comment) {
  return new NodeObject(SyntaxKind.JSDocImportTag, {
    tagName,
    importClause,
    moduleSpecifier,
    attributes,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocCallbackTag(tagName, typeExpression, name, comment) {
  return new NodeObject(SyntaxKind.JSDocCallbackTag, {
    tagName,
    typeExpression,
    name,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocOverloadTag(tagName, typeExpression, comment) {
  return new NodeObject(SyntaxKind.JSDocOverloadTag, {
    tagName,
    typeExpression,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocTypedefTag(tagName, typeExpression, name, comment) {
  return new NodeObject(SyntaxKind.JSDocTypedefTag, {
    tagName,
    typeExpression,
    name,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocSignature(typeParameters, parameters, type) {
  return new NodeObject(SyntaxKind.JSDocSignature, {
    typeParameters: typeParameters ? createNodeArray(typeParameters) : void 0,
    parameters: createNodeArray(parameters),
    type
  });
}
function createJSDocNameReference(name) {
  return new NodeObject(SyntaxKind.JSDocNameReference, {
    name
  });
}
function createModuleDeclaration(modifiers, keyword, name, attributes, body) {
  return new NodeObject(SyntaxKind.ModuleDeclaration, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    keyword,
    name,
    attributes,
    body
  });
}
function createImportEqualsDeclaration(modifiers, isTypeOnly = false, name, moduleReference) {
  return new NodeObject(SyntaxKind.ImportEqualsDeclaration, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    isTypeOnly,
    name,
    moduleReference
  });
}
function createExportDeclaration(modifiers, isTypeOnly = false, exportClause, moduleSpecifier, attributes) {
  return new NodeObject(SyntaxKind.ExportDeclaration, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    isTypeOnly,
    exportClause,
    moduleSpecifier,
    attributes
  });
}
function createImportTypeNode(isTypeOf = false, argument, attributes, qualifier, typeArguments) {
  return new NodeObject(SyntaxKind.ImportType, {
    isTypeOf,
    argument,
    attributes,
    qualifier,
    typeArguments: typeArguments ? createNodeArray(typeArguments) : void 0
  });
}
function createImportClause(phaseModifier, name, namedBindings) {
  return new NodeObject(SyntaxKind.ImportClause, {
    phaseModifier,
    name,
    namedBindings
  });
}
function createImportSpecifier(isTypeOnly = false, propertyName, name) {
  return new NodeObject(SyntaxKind.ImportSpecifier, {
    isTypeOnly,
    propertyName,
    name
  });
}
function createJSDocLink(name, text) {
  return new NodeObject(SyntaxKind.JSDocLink, {
    name,
    text
  });
}
function createJSDocLinkPlain(name, text) {
  return new NodeObject(SyntaxKind.JSDocLinkPlain, {
    name,
    text
  });
}
function createJSDocLinkCode(name, text) {
  return new NodeObject(SyntaxKind.JSDocLinkCode, {
    name,
    text
  });
}
function createTypeParameterDeclaration(modifiers, name, constraint, expression, defaultType) {
  return new NodeObject(SyntaxKind.TypeParameter, {
    modifiers: modifiers ? createNodeArray(modifiers) : void 0,
    name,
    constraint,
    expression,
    defaultType
  });
}
function createSyntheticReferenceExpression(expression, thisArg) {
  return new NodeObject(SyntaxKind.SyntheticReferenceExpression, {
    expression,
    thisArg
  });
}
function createJSDocTypeLiteral(jsdocPropertyTags, isArrayType = false) {
  return new NodeObject(SyntaxKind.JSDocTypeLiteral, {
    jsdocPropertyTags,
    isArrayType
  });
}
function createForInStatement(awaitModifier, initializer, expression, statement) {
  return new NodeObject(SyntaxKind.ForInStatement, {
    awaitModifier,
    initializer,
    expression,
    statement
  });
}
function createForOfStatement(awaitModifier, initializer, expression, statement) {
  return new NodeObject(SyntaxKind.ForOfStatement, {
    awaitModifier,
    initializer,
    expression,
    statement
  });
}
function createObjectBindingPattern(elements) {
  return new NodeObject(SyntaxKind.ObjectBindingPattern, {
    elements: createNodeArray(elements)
  });
}
function createArrayBindingPattern(elements) {
  return new NodeObject(SyntaxKind.ArrayBindingPattern, {
    elements: createNodeArray(elements)
  });
}
function createJSDocParameterTag(tagName, name, isBracketed, typeExpression, isNameFirst, comment) {
  return new NodeObject(SyntaxKind.JSDocParameterTag, {
    tagName,
    name,
    isBracketed,
    typeExpression,
    isNameFirst,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function createJSDocPropertyTag(tagName, name, isBracketed, typeExpression, isNameFirst, comment) {
  return new NodeObject(SyntaxKind.JSDocPropertyTag, {
    tagName,
    name,
    isBracketed,
    typeExpression,
    isNameFirst,
    comment: comment ? createNodeArray(comment) : void 0
  });
}
function updateQualifiedName(node, left, right) {
  return node.left !== left || node.right !== right ? update(createQualifiedName(left, right), node) : node;
}
function updateComputedPropertyName(node, expression) {
  return node.expression !== expression ? update(createComputedPropertyName(expression), node) : node;
}
function updateDecorator(node, expression) {
  return node.expression !== expression ? update(createDecorator(expression), node) : node;
}
function updateIfStatement(node, expression, thenStatement, elseStatement) {
  return node.expression !== expression || node.thenStatement !== thenStatement || node.elseStatement !== elseStatement ? update(createIfStatement(expression, thenStatement, elseStatement), node) : node;
}
function updateDoStatement(node, statement, expression) {
  return node.statement !== statement || node.expression !== expression ? update(createDoStatement(statement, expression), node) : node;
}
function updateWhileStatement(node, expression, statement) {
  return node.expression !== expression || node.statement !== statement ? update(createWhileStatement(expression, statement), node) : node;
}
function updateForStatement(node, initializer, condition, incrementor, statement) {
  return node.initializer !== initializer || node.condition !== condition || node.incrementor !== incrementor || node.statement !== statement ? update(createForStatement(initializer, condition, incrementor, statement), node) : node;
}
function updateBreakStatement(node, label) {
  return node.label !== label ? update(createBreakStatement(label), node) : node;
}
function updateContinueStatement(node, label) {
  return node.label !== label ? update(createContinueStatement(label), node) : node;
}
function updateReturnStatement(node, expression) {
  return node.expression !== expression ? update(createReturnStatement(expression), node) : node;
}
function updateWithStatement(node, expression, statement) {
  return node.expression !== expression || node.statement !== statement ? update(createWithStatement(expression, statement), node) : node;
}
function updateSwitchStatement(node, expression, caseBlock) {
  return node.expression !== expression || node.caseBlock !== caseBlock ? update(createSwitchStatement(expression, caseBlock), node) : node;
}
function updateCaseBlock(node, clauses) {
  return node.clauses !== clauses ? update(createCaseBlock(clauses), node) : node;
}
function updateCaseClause(node, expression, statements) {
  return node.expression !== expression || node.statements !== statements ? update(createCaseClause(expression, statements), node) : node;
}
function updateDefaultClause(node, statements) {
  return node.statements !== statements ? update(createDefaultClause(statements), node) : node;
}
function updateThrowStatement(node, expression) {
  return node.expression !== expression ? update(createThrowStatement(expression), node) : node;
}
function updateTryStatement(node, tryBlock, catchClause, finallyBlock) {
  return node.tryBlock !== tryBlock || node.catchClause !== catchClause || node.finallyBlock !== finallyBlock ? update(createTryStatement(tryBlock, catchClause, finallyBlock), node) : node;
}
function updateCatchClause(node, variableDeclaration, block) {
  return node.variableDeclaration !== variableDeclaration || node.block !== block ? update(createCatchClause(variableDeclaration, block), node) : node;
}
function updateLabeledStatement(node, label, statement) {
  return node.label !== label || node.statement !== statement ? update(createLabeledStatement(label, statement), node) : node;
}
function updateExpressionStatement(node, expression) {
  return node.expression !== expression ? update(createExpressionStatement(expression), node) : node;
}
function updateBlock(node, statements) {
  return node.statements !== statements ? update(createBlock(statements, node.multiLine), node) : node;
}
function updateVariableStatement(node, modifiers, declarationList) {
  return node.modifiers !== modifiers || node.declarationList !== declarationList ? update(createVariableStatement(modifiers, declarationList), node) : node;
}
function updateVariableDeclaration(node, name, exclamationToken, type, initializer) {
  return node.name !== name || node.exclamationToken !== exclamationToken || node.type !== type || node.initializer !== initializer ? update(createVariableDeclaration(name, exclamationToken, type, initializer), node) : node;
}
function updateVariableDeclarationList(node, declarations) {
  return node.declarations !== declarations ? update(createVariableDeclarationList(declarations, node.flags), node) : node;
}
function updateParameterDeclaration(node, modifiers, dotDotDotToken, name, questionToken, type, initializer) {
  return node.modifiers !== modifiers || node.dotDotDotToken !== dotDotDotToken || node.name !== name || node.questionToken !== questionToken || node.type !== type || node.initializer !== initializer ? update(createParameterDeclaration(modifiers, dotDotDotToken, name, questionToken, type, initializer), node) : node;
}
function updateBindingElement(node, dotDotDotToken, propertyName, name, initializer) {
  return node.dotDotDotToken !== dotDotDotToken || node.propertyName !== propertyName || node.name !== name || node.initializer !== initializer ? update(createBindingElement(dotDotDotToken, propertyName, name, initializer), node) : node;
}
function updateMissingDeclaration(node, modifiers) {
  return node.modifiers !== modifiers ? update(createMissingDeclaration(modifiers), node) : node;
}
function updateFunctionDeclaration(node, modifiers, asteriskToken, name, typeParameters, parameters, type, body) {
  return node.modifiers !== modifiers || node.asteriskToken !== asteriskToken || node.name !== name || node.typeParameters !== typeParameters || node.parameters !== parameters || node.type !== type || node.body !== body ? update(createFunctionDeclaration(modifiers, asteriskToken, name, typeParameters, parameters, type, body), node) : node;
}
function updateClassDeclaration(node, modifiers, name, typeParameters, heritageClauses, members) {
  return node.modifiers !== modifiers || node.name !== name || node.typeParameters !== typeParameters || node.heritageClauses !== heritageClauses || node.members !== members ? update(createClassDeclaration(modifiers, name, typeParameters, heritageClauses, members), node) : node;
}
function updateClassExpression(node, modifiers, name, typeParameters, heritageClauses, members) {
  return node.modifiers !== modifiers || node.name !== name || node.typeParameters !== typeParameters || node.heritageClauses !== heritageClauses || node.members !== members ? update(createClassExpression(modifiers, name, typeParameters, heritageClauses, members), node) : node;
}
function updateHeritageClause(node, types) {
  return node.types !== types ? update(createHeritageClause(node.token, types), node) : node;
}
function updateInterfaceDeclaration(node, modifiers, name, typeParameters, heritageClauses, members) {
  return node.modifiers !== modifiers || node.name !== name || node.typeParameters !== typeParameters || node.heritageClauses !== heritageClauses || node.members !== members ? update(createInterfaceDeclaration(modifiers, name, typeParameters, heritageClauses, members), node) : node;
}
function updateTypeAliasDeclaration(node, modifiers, name, typeParameters, type) {
  return node.modifiers !== modifiers || node.name !== name || node.typeParameters !== typeParameters || node.type !== type ? update(createTypeAliasDeclaration(modifiers, name, typeParameters, type), node) : node;
}
function updateEnumMember(node, name, initializer) {
  return node.name !== name || node.initializer !== initializer ? update(createEnumMember(name, initializer), node) : node;
}
function updateEnumDeclaration(node, modifiers, name, members) {
  return node.modifiers !== modifiers || node.name !== name || node.members !== members ? update(createEnumDeclaration(modifiers, name, members), node) : node;
}
function updateModuleBlock(node, statements) {
  return node.statements !== statements ? update(createModuleBlock(statements), node) : node;
}
function updateImportDeclaration(node, modifiers, importClause, moduleSpecifier, attributes) {
  return node.modifiers !== modifiers || node.importClause !== importClause || node.moduleSpecifier !== moduleSpecifier || node.attributes !== attributes ? update(createImportDeclaration(modifiers, importClause, moduleSpecifier, attributes), node) : node;
}
function updateExternalModuleReference(node, expression) {
  return node.expression !== expression ? update(createExternalModuleReference(expression), node) : node;
}
function updateNamespaceImport(node, name) {
  return node.name !== name ? update(createNamespaceImport(name), node) : node;
}
function updateNamedImports(node, elements) {
  return node.elements !== elements ? update(createNamedImports(elements), node) : node;
}
function updateExportAssignment(node, modifiers, type, expression) {
  return node.modifiers !== modifiers || node.type !== type || node.expression !== expression ? update(createExportAssignment(modifiers, node.isExportEquals, type, expression), node) : node;
}
function updateNamespaceExportDeclaration(node, modifiers, name) {
  return node.modifiers !== modifiers || node.name !== name ? update(createNamespaceExportDeclaration(modifiers, name), node) : node;
}
function updateNamespaceExport(node, name) {
  return node.name !== name ? update(createNamespaceExport(name), node) : node;
}
function updateNamedExports(node, elements) {
  return node.elements !== elements ? update(createNamedExports(elements), node) : node;
}
function updateExportSpecifier(node, propertyName, name) {
  return node.propertyName !== propertyName || node.name !== name ? update(createExportSpecifier(node.isTypeOnly, propertyName, name), node) : node;
}
function updateCallSignatureDeclaration(node, typeParameters, parameters, type) {
  return node.typeParameters !== typeParameters || node.parameters !== parameters || node.type !== type ? update(createCallSignatureDeclaration(typeParameters, parameters, type), node) : node;
}
function updateConstructSignatureDeclaration(node, typeParameters, parameters, type) {
  return node.typeParameters !== typeParameters || node.parameters !== parameters || node.type !== type ? update(createConstructSignatureDeclaration(typeParameters, parameters, type), node) : node;
}
function updateConstructorDeclaration(node, modifiers, typeParameters, parameters, type, body) {
  return node.modifiers !== modifiers || node.typeParameters !== typeParameters || node.parameters !== parameters || node.type !== type || node.body !== body ? update(createConstructorDeclaration(modifiers, typeParameters, parameters, type, body), node) : node;
}
function updateGetAccessorDeclaration(node, modifiers, name, typeParameters, parameters, type, body) {
  return node.modifiers !== modifiers || node.name !== name || node.typeParameters !== typeParameters || node.parameters !== parameters || node.type !== type || node.body !== body ? update(createGetAccessorDeclaration(modifiers, name, typeParameters, parameters, type, body), node) : node;
}
function updateSetAccessorDeclaration(node, modifiers, name, typeParameters, parameters, type, body) {
  return node.modifiers !== modifiers || node.name !== name || node.typeParameters !== typeParameters || node.parameters !== parameters || node.type !== type || node.body !== body ? update(createSetAccessorDeclaration(modifiers, name, typeParameters, parameters, type, body), node) : node;
}
function updateIndexSignatureDeclaration(node, modifiers, parameters, type) {
  return node.modifiers !== modifiers || node.parameters !== parameters || node.type !== type ? update(createIndexSignatureDeclaration(modifiers, parameters, type), node) : node;
}
function updateMethodSignatureDeclaration(node, modifiers, name, postfixToken, typeParameters, parameters, type) {
  return node.modifiers !== modifiers || node.name !== name || node.postfixToken !== postfixToken || node.typeParameters !== typeParameters || node.parameters !== parameters || node.type !== type ? update(createMethodSignatureDeclaration(modifiers, name, postfixToken, typeParameters, parameters, type), node) : node;
}
function updateMethodDeclaration(node, modifiers, asteriskToken, name, postfixToken, typeParameters, parameters, type, body) {
  return node.modifiers !== modifiers || node.asteriskToken !== asteriskToken || node.name !== name || node.postfixToken !== postfixToken || node.typeParameters !== typeParameters || node.parameters !== parameters || node.type !== type || node.body !== body ? update(createMethodDeclaration(modifiers, asteriskToken, name, postfixToken, typeParameters, parameters, type, body), node) : node;
}
function updatePropertySignatureDeclaration(node, modifiers, name, postfixToken, type, initializer) {
  return node.modifiers !== modifiers || node.name !== name || node.postfixToken !== postfixToken || node.type !== type || node.initializer !== initializer ? update(createPropertySignatureDeclaration(modifiers, name, postfixToken, type, initializer), node) : node;
}
function updatePropertyDeclaration(node, modifiers, name, postfixToken, type, initializer) {
  return node.modifiers !== modifiers || node.name !== name || node.postfixToken !== postfixToken || node.type !== type || node.initializer !== initializer ? update(createPropertyDeclaration(modifiers, name, postfixToken, type, initializer), node) : node;
}
function updateClassStaticBlockDeclaration(node, modifiers, body) {
  return node.modifiers !== modifiers || node.body !== body ? update(createClassStaticBlockDeclaration(modifiers, body), node) : node;
}
function updateBinaryExpression(node, modifiers, left, type, operatorToken, right) {
  return node.modifiers !== modifiers || node.left !== left || node.type !== type || node.operatorToken !== operatorToken || node.right !== right ? update(createBinaryExpression(modifiers, left, type, operatorToken, right), node) : node;
}
function updatePrefixUnaryExpression(node, operand) {
  return node.operand !== operand ? update(createPrefixUnaryExpression(node.operator, operand), node) : node;
}
function updatePostfixUnaryExpression(node, operand) {
  return node.operand !== operand ? update(createPostfixUnaryExpression(operand, node.operator), node) : node;
}
function updateYieldExpression(node, asteriskToken, expression) {
  return node.asteriskToken !== asteriskToken || node.expression !== expression ? update(createYieldExpression(asteriskToken, expression), node) : node;
}
function updateArrowFunction(node, modifiers, typeParameters, parameters, type, equalsGreaterThanToken, body) {
  return node.modifiers !== modifiers || node.typeParameters !== typeParameters || node.parameters !== parameters || node.type !== type || node.equalsGreaterThanToken !== equalsGreaterThanToken || node.body !== body ? update(createArrowFunction(modifiers, typeParameters, parameters, type, equalsGreaterThanToken, body), node) : node;
}
function updateFunctionExpression(node, modifiers, asteriskToken, name, typeParameters, parameters, type, body) {
  return node.modifiers !== modifiers || node.asteriskToken !== asteriskToken || node.name !== name || node.typeParameters !== typeParameters || node.parameters !== parameters || node.type !== type || node.body !== body ? update(createFunctionExpression(modifiers, asteriskToken, name, typeParameters, parameters, type, body), node) : node;
}
function updateAsExpression(node, expression, type) {
  return node.expression !== expression || node.type !== type ? update(createAsExpression(expression, type), node) : node;
}
function updateSatisfiesExpression(node, expression, type) {
  return node.expression !== expression || node.type !== type ? update(createSatisfiesExpression(expression, type), node) : node;
}
function updateConditionalExpression(node, condition, questionToken, whenTrue, colonToken, whenFalse) {
  return node.condition !== condition || node.questionToken !== questionToken || node.whenTrue !== whenTrue || node.colonToken !== colonToken || node.whenFalse !== whenFalse ? update(createConditionalExpression(condition, questionToken, whenTrue, colonToken, whenFalse), node) : node;
}
function updatePropertyAccessExpression(node, expression, questionDotToken, name) {
  return node.expression !== expression || node.questionDotToken !== questionDotToken || node.name !== name ? update(createPropertyAccessExpression(expression, questionDotToken, name, node.flags), node) : node;
}
function updateElementAccessExpression(node, expression, questionDotToken, argumentExpression) {
  return node.expression !== expression || node.questionDotToken !== questionDotToken || node.argumentExpression !== argumentExpression ? update(createElementAccessExpression(expression, questionDotToken, argumentExpression, node.flags), node) : node;
}
function updateCallExpression(node, expression, questionDotToken, typeArguments, arguments_) {
  return node.expression !== expression || node.questionDotToken !== questionDotToken || node.typeArguments !== typeArguments || node.arguments !== arguments_ ? update(createCallExpression(expression, questionDotToken, typeArguments, arguments_, node.flags), node) : node;
}
function updateNewExpression(node, expression, typeArguments, arguments_) {
  return node.expression !== expression || node.typeArguments !== typeArguments || node.arguments !== arguments_ ? update(createNewExpression(expression, typeArguments, arguments_), node) : node;
}
function updateMetaProperty(node, name) {
  return node.name !== name ? update(createMetaProperty(node.keywordToken, name), node) : node;
}
function updateNonNullExpression(node, expression) {
  return node.expression !== expression ? update(createNonNullExpression(expression, node.flags), node) : node;
}
function updateSpreadElement(node, expression) {
  return node.expression !== expression ? update(createSpreadElement(expression), node) : node;
}
function updateTemplateExpression(node, head, templateSpans) {
  return node.head !== head || node.templateSpans !== templateSpans ? update(createTemplateExpression(head, templateSpans), node) : node;
}
function updateTemplateSpan(node, expression, literal) {
  return node.expression !== expression || node.literal !== literal ? update(createTemplateSpan(expression, literal), node) : node;
}
function updateTaggedTemplateExpression(node, tag, questionDotToken, typeArguments, template) {
  return node.tag !== tag || node.questionDotToken !== questionDotToken || node.typeArguments !== typeArguments || node.template !== template ? update(createTaggedTemplateExpression(tag, questionDotToken, typeArguments, template, node.flags), node) : node;
}
function updateParenthesizedExpression(node, expression) {
  return node.expression !== expression ? update(createParenthesizedExpression(expression), node) : node;
}
function updateArrayLiteralExpression(node, elements) {
  return node.elements !== elements ? update(createArrayLiteralExpression(elements, node.multiLine), node) : node;
}
function updateObjectLiteralExpression(node, properties) {
  return node.properties !== properties ? update(createObjectLiteralExpression(properties, node.multiLine), node) : node;
}
function updateSpreadAssignment(node, expression) {
  return node.expression !== expression ? update(createSpreadAssignment(expression), node) : node;
}
function updatePropertyAssignment(node, modifiers, name, postfixToken, type, initializer) {
  return node.modifiers !== modifiers || node.name !== name || node.postfixToken !== postfixToken || node.type !== type || node.initializer !== initializer ? update(createPropertyAssignment(modifiers, name, postfixToken, type, initializer), node) : node;
}
function updateShorthandPropertyAssignment(node, modifiers, name, postfixToken, type, equalsToken, objectAssignmentInitializer) {
  return node.modifiers !== modifiers || node.name !== name || node.postfixToken !== postfixToken || node.type !== type || node.equalsToken !== equalsToken || node.objectAssignmentInitializer !== objectAssignmentInitializer ? update(createShorthandPropertyAssignment(modifiers, name, postfixToken, type, equalsToken, objectAssignmentInitializer), node) : node;
}
function updateDeleteExpression(node, expression) {
  return node.expression !== expression ? update(createDeleteExpression(expression), node) : node;
}
function updateTypeOfExpression(node, expression) {
  return node.expression !== expression ? update(createTypeOfExpression(expression), node) : node;
}
function updateVoidExpression(node, expression) {
  return node.expression !== expression ? update(createVoidExpression(expression), node) : node;
}
function updateAwaitExpression(node, expression) {
  return node.expression !== expression ? update(createAwaitExpression(expression), node) : node;
}
function updateTypeAssertion(node, type, expression) {
  return node.type !== type || node.expression !== expression ? update(createTypeAssertion(type, expression), node) : node;
}
function updateUnionTypeNode(node, types) {
  return node.types !== types ? update(createUnionTypeNode(types), node) : node;
}
function updateIntersectionTypeNode(node, types) {
  return node.types !== types ? update(createIntersectionTypeNode(types), node) : node;
}
function updateConditionalTypeNode(node, checkType, extendsType, trueType, falseType) {
  return node.checkType !== checkType || node.extendsType !== extendsType || node.trueType !== trueType || node.falseType !== falseType ? update(createConditionalTypeNode(checkType, extendsType, trueType, falseType), node) : node;
}
function updateTypeOperatorNode(node, type) {
  return node.type !== type ? update(createTypeOperatorNode(node.operator, type), node) : node;
}
function updateInferTypeNode(node, typeParameter) {
  return node.typeParameter !== typeParameter ? update(createInferTypeNode(typeParameter), node) : node;
}
function updateArrayTypeNode(node, elementType) {
  return node.elementType !== elementType ? update(createArrayTypeNode(elementType), node) : node;
}
function updateIndexedAccessTypeNode(node, objectType, indexType) {
  return node.objectType !== objectType || node.indexType !== indexType ? update(createIndexedAccessTypeNode(objectType, indexType), node) : node;
}
function updateTypeReferenceNode(node, typeName, typeArguments) {
  return node.typeName !== typeName || node.typeArguments !== typeArguments ? update(createTypeReferenceNode(typeName, typeArguments), node) : node;
}
function updateExpressionWithTypeArguments(node, expression, typeArguments) {
  return node.expression !== expression || node.typeArguments !== typeArguments ? update(createExpressionWithTypeArguments(expression, typeArguments), node) : node;
}
function updateLiteralTypeNode(node, literal) {
  return node.literal !== literal ? update(createLiteralTypeNode(literal), node) : node;
}
function updateTypePredicateNode(node, assertsModifier, parameterName, type) {
  return node.assertsModifier !== assertsModifier || node.parameterName !== parameterName || node.type !== type ? update(createTypePredicateNode(assertsModifier, parameterName, type), node) : node;
}
function updateImportAttribute(node, name, value) {
  return node.name !== name || node.value !== value ? update(createImportAttribute(name, value), node) : node;
}
function updateImportAttributes(node, attributes) {
  return node.attributes !== attributes ? update(createImportAttributes(node.token, attributes, node.multiLine), node) : node;
}
function updateTypeQueryNode(node, exprName, typeArguments) {
  return node.exprName !== exprName || node.typeArguments !== typeArguments ? update(createTypeQueryNode(exprName, typeArguments), node) : node;
}
function updateMappedTypeNode(node, readonlyToken, typeParameter, nameType, questionToken, type, members) {
  return node.readonlyToken !== readonlyToken || node.typeParameter !== typeParameter || node.nameType !== nameType || node.questionToken !== questionToken || node.type !== type || node.members !== members ? update(createMappedTypeNode(readonlyToken, typeParameter, nameType, questionToken, type, members), node) : node;
}
function updateTypeLiteralNode(node, members) {
  return node.members !== members ? update(createTypeLiteralNode(members), node) : node;
}
function updateTupleTypeNode(node, elements) {
  return node.elements !== elements ? update(createTupleTypeNode(elements), node) : node;
}
function updateNamedTupleMember(node, dotDotDotToken, name, questionToken, type) {
  return node.dotDotDotToken !== dotDotDotToken || node.name !== name || node.questionToken !== questionToken || node.type !== type ? update(createNamedTupleMember(dotDotDotToken, name, questionToken, type), node) : node;
}
function updateOptionalTypeNode(node, type) {
  return node.type !== type ? update(createOptionalTypeNode(type), node) : node;
}
function updateRestTypeNode(node, type) {
  return node.type !== type ? update(createRestTypeNode(type), node) : node;
}
function updateParenthesizedTypeNode(node, type) {
  return node.type !== type ? update(createParenthesizedTypeNode(type), node) : node;
}
function updateFunctionTypeNode(node, typeParameters, parameters, type) {
  return node.typeParameters !== typeParameters || node.parameters !== parameters || node.type !== type ? update(createFunctionTypeNode(typeParameters, parameters, type), node) : node;
}
function updateConstructorTypeNode(node, modifiers, typeParameters, parameters, type) {
  return node.modifiers !== modifiers || node.typeParameters !== typeParameters || node.parameters !== parameters || node.type !== type ? update(createConstructorTypeNode(modifiers, typeParameters, parameters, type), node) : node;
}
function updateTemplateLiteralTypeNode(node, head, templateSpans) {
  return node.head !== head || node.templateSpans !== templateSpans ? update(createTemplateLiteralTypeNode(head, templateSpans), node) : node;
}
function updateTemplateLiteralTypeSpan(node, type, literal) {
  return node.type !== type || node.literal !== literal ? update(createTemplateLiteralTypeSpan(type, literal), node) : node;
}
function updateSyntheticExpression(node, tupleNameSource) {
  return node.tupleNameSource !== tupleNameSource ? update(createSyntheticExpression(node.type, node.isSpread, tupleNameSource), node) : node;
}
function updatePartiallyEmittedExpression(node, expression) {
  return node.expression !== expression ? update(createPartiallyEmittedExpression(expression), node) : node;
}
function updateJsxElement(node, openingElement, children, closingElement) {
  return node.openingElement !== openingElement || node.children !== children || node.closingElement !== closingElement ? update(createJsxElement(openingElement, children, closingElement), node) : node;
}
function updateJsxAttributes(node, properties) {
  return node.properties !== properties ? update(createJsxAttributes(properties), node) : node;
}
function updateJsxNamespacedName(node, namespace, name) {
  return node.namespace !== namespace || node.name !== name ? update(createJsxNamespacedName(namespace, name), node) : node;
}
function updateJsxOpeningElement(node, tagName, typeArguments, attributes) {
  return node.tagName !== tagName || node.typeArguments !== typeArguments || node.attributes !== attributes ? update(createJsxOpeningElement(tagName, typeArguments, attributes), node) : node;
}
function updateJsxSelfClosingElement(node, tagName, typeArguments, attributes) {
  return node.tagName !== tagName || node.typeArguments !== typeArguments || node.attributes !== attributes ? update(createJsxSelfClosingElement(tagName, typeArguments, attributes), node) : node;
}
function updateJsxFragment(node, openingFragment, children, closingFragment) {
  return node.openingFragment !== openingFragment || node.children !== children || node.closingFragment !== closingFragment ? update(createJsxFragment(openingFragment, children, closingFragment), node) : node;
}
function updateJsxAttribute(node, name, initializer) {
  return node.name !== name || node.initializer !== initializer ? update(createJsxAttribute(name, initializer), node) : node;
}
function updateJsxSpreadAttribute(node, expression) {
  return node.expression !== expression ? update(createJsxSpreadAttribute(expression), node) : node;
}
function updateJsxClosingElement(node, tagName) {
  return node.tagName !== tagName ? update(createJsxClosingElement(tagName), node) : node;
}
function updateJsxExpression(node, dotDotDotToken, expression) {
  return node.dotDotDotToken !== dotDotDotToken || node.expression !== expression ? update(createJsxExpression(dotDotDotToken, expression), node) : node;
}
function updateSyntaxList(node, children) {
  return node.children !== children ? update(createSyntaxList(children), node) : node;
}
function updateJSDoc(node, comment, tags) {
  return node.comment !== comment || node.tags !== tags ? update(createJSDoc(comment, tags), node) : node;
}
function updateJSDocTypeExpression(node, type) {
  return node.type !== type ? update(createJSDocTypeExpression(type), node) : node;
}
function updateJSDocNonNullableType(node, type) {
  return node.type !== type ? update(createJSDocNonNullableType(type), node) : node;
}
function updateJSDocNullableType(node, type) {
  return node.type !== type ? update(createJSDocNullableType(type), node) : node;
}
function updateJSDocVariadicType(node, type) {
  return node.type !== type ? update(createJSDocVariadicType(type), node) : node;
}
function updateJSDocOptionalType(node, type) {
  return node.type !== type ? update(createJSDocOptionalType(type), node) : node;
}
function updateJSDocTypeTag(node, tagName, typeExpression, comment) {
  return node.tagName !== tagName || node.typeExpression !== typeExpression || node.comment !== comment ? update(createJSDocTypeTag(tagName, typeExpression, comment), node) : node;
}
function updateJSDocUnknownTag(node, tagName, comment) {
  return node.tagName !== tagName || node.comment !== comment ? update(createJSDocUnknownTag(tagName, comment), node) : node;
}
function updateJSDocTemplateTag(node, tagName, constraint, typeParameters, comment) {
  return node.tagName !== tagName || node.constraint !== constraint || node.typeParameters !== typeParameters || node.comment !== comment ? update(createJSDocTemplateTag(tagName, constraint, typeParameters, comment), node) : node;
}
function updateJSDocReturnTag(node, tagName, typeExpression, comment) {
  return node.tagName !== tagName || node.typeExpression !== typeExpression || node.comment !== comment ? update(createJSDocReturnTag(tagName, typeExpression, comment), node) : node;
}
function updateJSDocPublicTag(node, tagName, comment) {
  return node.tagName !== tagName || node.comment !== comment ? update(createJSDocPublicTag(tagName, comment), node) : node;
}
function updateJSDocPrivateTag(node, tagName, comment) {
  return node.tagName !== tagName || node.comment !== comment ? update(createJSDocPrivateTag(tagName, comment), node) : node;
}
function updateJSDocProtectedTag(node, tagName, comment) {
  return node.tagName !== tagName || node.comment !== comment ? update(createJSDocProtectedTag(tagName, comment), node) : node;
}
function updateJSDocReadonlyTag(node, tagName, comment) {
  return node.tagName !== tagName || node.comment !== comment ? update(createJSDocReadonlyTag(tagName, comment), node) : node;
}
function updateJSDocOverrideTag(node, tagName, comment) {
  return node.tagName !== tagName || node.comment !== comment ? update(createJSDocOverrideTag(tagName, comment), node) : node;
}
function updateJSDocDeprecatedTag(node, tagName, comment) {
  return node.tagName !== tagName || node.comment !== comment ? update(createJSDocDeprecatedTag(tagName, comment), node) : node;
}
function updateJSDocSeeTag(node, tagName, nameExpression, comment) {
  return node.tagName !== tagName || node.nameExpression !== nameExpression || node.comment !== comment ? update(createJSDocSeeTag(tagName, nameExpression, comment), node) : node;
}
function updateJSDocImplementsTag(node, tagName, className, comment) {
  return node.tagName !== tagName || node.className !== className || node.comment !== comment ? update(createJSDocImplementsTag(tagName, className, comment), node) : node;
}
function updateJSDocAugmentsTag(node, tagName, className, comment) {
  return node.tagName !== tagName || node.className !== className || node.comment !== comment ? update(createJSDocAugmentsTag(tagName, className, comment), node) : node;
}
function updateJSDocSatisfiesTag(node, tagName, typeExpression, comment) {
  return node.tagName !== tagName || node.typeExpression !== typeExpression || node.comment !== comment ? update(createJSDocSatisfiesTag(tagName, typeExpression, comment), node) : node;
}
function updateJSDocThrowsTag(node, tagName, typeExpression, comment) {
  return node.tagName !== tagName || node.typeExpression !== typeExpression || node.comment !== comment ? update(createJSDocThrowsTag(tagName, typeExpression, comment), node) : node;
}
function updateJSDocThisTag(node, tagName, typeExpression, comment) {
  return node.tagName !== tagName || node.typeExpression !== typeExpression || node.comment !== comment ? update(createJSDocThisTag(tagName, typeExpression, comment), node) : node;
}
function updateJSDocImportTag(node, tagName, importClause, moduleSpecifier, attributes, comment) {
  return node.tagName !== tagName || node.importClause !== importClause || node.moduleSpecifier !== moduleSpecifier || node.attributes !== attributes || node.comment !== comment ? update(createJSDocImportTag(tagName, importClause, moduleSpecifier, attributes, comment), node) : node;
}
function updateJSDocCallbackTag(node, tagName, typeExpression, name, comment) {
  return node.tagName !== tagName || node.typeExpression !== typeExpression || node.name !== name || node.comment !== comment ? update(createJSDocCallbackTag(tagName, typeExpression, name, comment), node) : node;
}
function updateJSDocOverloadTag(node, tagName, typeExpression, comment) {
  return node.tagName !== tagName || node.typeExpression !== typeExpression || node.comment !== comment ? update(createJSDocOverloadTag(tagName, typeExpression, comment), node) : node;
}
function updateJSDocTypedefTag(node, tagName, typeExpression, name, comment) {
  return node.tagName !== tagName || node.typeExpression !== typeExpression || node.name !== name || node.comment !== comment ? update(createJSDocTypedefTag(tagName, typeExpression, name, comment), node) : node;
}
function updateJSDocSignature(node, typeParameters, parameters, type) {
  return node.typeParameters !== typeParameters || node.parameters !== parameters || node.type !== type ? update(createJSDocSignature(typeParameters, parameters, type), node) : node;
}
function updateJSDocNameReference(node, name) {
  return node.name !== name ? update(createJSDocNameReference(name), node) : node;
}
function updateModuleDeclaration(node, modifiers, name, attributes, body) {
  return node.modifiers !== modifiers || node.name !== name || node.attributes !== attributes || node.body !== body ? update(createModuleDeclaration(modifiers, node.keyword, name, attributes, body), node) : node;
}
function updateImportEqualsDeclaration(node, modifiers, name, moduleReference) {
  return node.modifiers !== modifiers || node.name !== name || node.moduleReference !== moduleReference ? update(createImportEqualsDeclaration(modifiers, node.isTypeOnly, name, moduleReference), node) : node;
}
function updateExportDeclaration(node, modifiers, exportClause, moduleSpecifier, attributes) {
  return node.modifiers !== modifiers || node.exportClause !== exportClause || node.moduleSpecifier !== moduleSpecifier || node.attributes !== attributes ? update(createExportDeclaration(modifiers, node.isTypeOnly, exportClause, moduleSpecifier, attributes), node) : node;
}
function updateImportTypeNode(node, argument, attributes, qualifier, typeArguments) {
  return node.argument !== argument || node.attributes !== attributes || node.qualifier !== qualifier || node.typeArguments !== typeArguments ? update(createImportTypeNode(node.isTypeOf, argument, attributes, qualifier, typeArguments), node) : node;
}
function updateImportClause(node, name, namedBindings) {
  return node.name !== name || node.namedBindings !== namedBindings ? update(createImportClause(node.phaseModifier, name, namedBindings), node) : node;
}
function updateImportSpecifier(node, propertyName, name) {
  return node.propertyName !== propertyName || node.name !== name ? update(createImportSpecifier(node.isTypeOnly, propertyName, name), node) : node;
}
function updateJSDocLink(node, name) {
  return node.name !== name ? update(createJSDocLink(name, node.text), node) : node;
}
function updateJSDocLinkPlain(node, name) {
  return node.name !== name ? update(createJSDocLinkPlain(name, node.text), node) : node;
}
function updateJSDocLinkCode(node, name) {
  return node.name !== name ? update(createJSDocLinkCode(name, node.text), node) : node;
}
function updateTypeParameterDeclaration(node, modifiers, name, constraint, expression, defaultType) {
  return node.modifiers !== modifiers || node.name !== name || node.constraint !== constraint || node.expression !== expression || node.defaultType !== defaultType ? update(createTypeParameterDeclaration(modifiers, name, constraint, expression, defaultType), node) : node;
}
function updateSyntheticReferenceExpression(node, expression, thisArg) {
  return node.expression !== expression || node.thisArg !== thisArg ? update(createSyntheticReferenceExpression(expression, thisArg), node) : node;
}
function updateJSDocTypeLiteral(node, jsdocPropertyTags) {
  return node.jsdocPropertyTags !== jsdocPropertyTags ? update(createJSDocTypeLiteral(jsdocPropertyTags, node.isArrayType), node) : node;
}
function updateForInStatement(node, awaitModifier, initializer, expression, statement) {
  return node.awaitModifier !== awaitModifier || node.initializer !== initializer || node.expression !== expression || node.statement !== statement ? update(createForInStatement(awaitModifier, initializer, expression, statement), node) : node;
}
function updateForOfStatement(node, awaitModifier, initializer, expression, statement) {
  return node.awaitModifier !== awaitModifier || node.initializer !== initializer || node.expression !== expression || node.statement !== statement ? update(createForOfStatement(awaitModifier, initializer, expression, statement), node) : node;
}
function updateObjectBindingPattern(node, elements) {
  return node.elements !== elements ? update(createObjectBindingPattern(elements), node) : node;
}
function updateArrayBindingPattern(node, elements) {
  return node.elements !== elements ? update(createArrayBindingPattern(elements), node) : node;
}
function updateJSDocParameterTag(node, tagName, name, typeExpression, comment) {
  return node.tagName !== tagName || node.name !== name || node.typeExpression !== typeExpression || node.comment !== comment ? update(createJSDocParameterTag(tagName, name, node.isBracketed, typeExpression, node.isNameFirst, comment), node) : node;
}
function updateJSDocPropertyTag(node, tagName, name, typeExpression, comment) {
  return node.tagName !== tagName || node.name !== name || node.typeExpression !== typeExpression || node.comment !== comment ? update(createJSDocPropertyTag(tagName, name, node.isBracketed, typeExpression, node.isNameFirst, comment), node) : node;
}
function cloneSourceFileWithChanges(source, statements, endOfFileToken) {
  return new NodeObject(SyntaxKind.SourceFile, {
    ...cloneSourceFileData(source),
    statements: createNodeArray(statements),
    endOfFileToken
  });
}
function updateSourceFile(node, statements, endOfFileToken) {
  return node.statements !== statements || node.endOfFileToken !== endOfFileToken ? update(cloneSourceFileWithChanges(node, statements, endOfFileToken), node) : node;
}

// packages/typescript-hooks/node_modules/typescript/dist/internal/utils.js
var hasOwnProperty = Object.prototype.hasOwnProperty;
function hasProperty(map, key) {
  return hasOwnProperty.call(map, key);
}
function assertNever(member, message = "Illegal value:", stackCrawlMark) {
  const detail = typeof member === "object" && hasProperty(member, "kind") && hasProperty(member, "pos") ? "SyntaxKind: " + formatSyntaxKind(member.kind) : JSON.stringify(member);
  return fail(`${message} ${detail}`, stackCrawlMark || assertNever);
}
function fail(message, stackCrawlMark) {
  debugger;
  const e = new Error(message ? `Debug Failure. ${message}` : "Debug Failure.");
  if (Error.captureStackTrace) {
    Error.captureStackTrace(e, stackCrawlMark || fail);
  }
  throw e;
}

// packages/typescript-hooks/node_modules/typescript/dist/ast/spanMap.js
var SpanMap = class {
  segments;
  originalIndex;
  /** Copies and sorts segments by virtual start, normalizing omitted features to `All`. */
  constructor(segments) {
    this.segments = segments.map((segment) => ({ ...segment, features: segment.features ?? SpanMapFeature.All })).sort((left, right) => left.virtualStart - right.virtualStart);
  }
  /** Reports whether a mapping is a precise, edit-safe projection through one verbatim segment. */
  static isExact(fidelity) {
    return fidelity === SpanMapFidelity.Exact;
  }
  /** Reports whether a mapping lies in one verbatim or atom segment. */
  static isSingleSegment(fidelity) {
    return fidelity === SpanMapFidelity.Exact || fidelity === SpanMapFidelity.Atom;
  }
  /** Reports whether the input had no counterpart in the target text. */
  static isNone(fidelity) {
    return fidelity === SpanMapFidelity.None;
  }
  /**
   * Maps a virtual range to original text. Gaps map to insertion points with `None` fidelity,
   * and ranges crossing segment boundaries map their endpoints with `Approximate` fidelity.
   */
  virtualToOriginalSpan(range) {
    return this.mapRange(
      range,
      this.segments,
      /*reverse*/
      false
    );
  }
  /** Maps a visible LS result only when every covered segment participates in `feature`. */
  virtualToOriginalSpanForFeature(range, feature) {
    const mapped = this.virtualToOriginalSpan(range);
    return this.virtualRangeSupportsFeature(range, feature) ? mapped : { ...mapped, fidelity: SpanMapFidelity.None };
  }
  /** Maps a virtual position to original text, using `None` fidelity for synthesized gaps. */
  virtualToOriginalPosition(position) {
    return this.mapPoint(
      position,
      this.segments,
      /*reverse*/
      false
    );
  }
  virtualToOriginalPositionForFeature(position, feature) {
    const mapped = this.virtualToOriginalPosition(position);
    const [index, inside] = segmentIndexAt(
      this.segments,
      position,
      /*reverse*/
      false
    );
    return inside && supportsFeature(this.segments[index], feature) ? mapped : { ...mapped, fidelity: SpanMapFidelity.None };
  }
  /**
   * Returns every virtual projection of an original position whose segment participates in `feature`.
   * Segment ends are inclusive for point mapping, so adjacent spans may both produce projections.
   * Results are ordered by virtual position; uncovered or disabled positions produce no results.
   */
  originalToVirtualPositions(position, feature) {
    const groups = segmentGroupsAtOriginalPosition(this.getOriginalIndex(), position);
    const results = [];
    for (const group of groups) {
      for (const segment of group.segments) {
        if (!supportsFeature(segment, feature))
          continue;
        const mapped = segment.kind === SpanMapKind.Verbatim ? { position: mapVerbatimPosition(
          segment,
          position,
          /*reverse*/
          true
        ), fidelity: SpanMapFidelity.Exact } : { position: group.atEnd ? segment.virtualEnd : segment.virtualStart, fidelity: SpanMapFidelity.Atom };
        if (!results.some((result) => result.position === mapped.position && result.fidelity === mapped.fidelity)) {
          results.push(mapped);
        }
      }
    }
    results.sort((left, right) => left.position - right.position);
    return results;
  }
  /**
   * Returns every feature-compatible virtual projection of an original range.
   * A range contained by one or more segments produces one exact or atom result per matching segment.
   *
   * A range that starts in one group and ends in another can have several possible virtual ranges. For
   * example, suppose two original segments are each copied twice into the virtual text:
   *
   * ```text
   * original:   [ A ][ B ]
   *                [---)       range from inside A to inside B
   *
   * virtual:    [ A ][ B ]      [ A ][ B ]
   *                ^   ^          ^   ^
   *              start end      start end
   *                1   3          11  13
   * ```
   *
   * The map says that the range may start at 1 or 11 and end at 3 or 13, but it does not say which copy of A
   * belongs with which copy of B. We choose the smallest range around each possible location, producing [1,3)
   * and [11,13). We do not return [1,13), because it contains both smaller candidates and would include code
   * that may be unrelated to the original range. These cross-group results have approximate fidelity.
   */
  originalToVirtualSpans(range, feature) {
    const start = range.pos;
    const end = Math.max(range.end, start);
    if (start === end) {
      return this.originalToVirtualPositions(start, feature).map(({ position, fidelity }) => ({
        range: { pos: position, end: position },
        fidelity
      }));
    }
    const lastCharacter = end - 1;
    const originalIndex = this.getOriginalIndex();
    const startSegments = segmentsAtOriginalPosition(originalIndex, start);
    const endSegments = segmentsAtOriginalPosition(originalIndex, lastCharacter);
    if (!startSegments || !endSegments)
      return [];
    const containing = startSegments.filter((segment) => end <= segment.originalEnd);
    if (containing.length > 0) {
      const results = [...originalToVirtualSpansInSegments(containing, start, end, feature)];
      if (results.length > 0) {
        results.sort((left, right) => left.range.pos - right.range.pos);
        return results;
      }
    }
    const starts = [...originalStartProjections(startSegments, start, feature)].sort((left, right) => left - right);
    const ends = [...originalEndProjections(endSegments, end, feature)].sort((left, right) => left - right);
    if (starts.length === 0 || ends.length === 0)
      return [];
    return starts.flatMap((virtualStart, index) => {
      const virtualEnd = ends.find((end2) => end2 >= virtualStart);
      return virtualEnd === void 0 || index + 1 < starts.length && starts[index + 1] <= virtualEnd ? [] : [{ range: { pos: virtualStart, end: virtualEnd }, fidelity: SpanMapFidelity.Approximate }];
    });
  }
  /** Maps one range through an ordered segment index in the direction selected by `reverse`. */
  mapRange(range, segments, reverse) {
    const start = range.pos;
    const end = Math.max(range.end, start);
    if (start === end) {
      const { position, fidelity } = this.mapPoint(start, segments, reverse);
      return { range: { pos: position, end: position }, fidelity };
    }
    const [startIndex, startInside] = segmentIndexAt(segments, start, reverse);
    const endProbe = end - 1;
    const [endIndex, endInside] = segmentIndexAt(segments, endProbe, reverse);
    if (startIndex === endIndex && startInside === endInside) {
      if (startInside) {
        const segment = segments[startIndex];
        if (segment.kind === SpanMapKind.Verbatim) {
          const mappedStart2 = mapVerbatimPosition(segment, start, reverse);
          const mappedEnd2 = Math.max(mappedStart2, mapVerbatimPosition(segment, end, reverse));
          return { range: { pos: mappedStart2, end: mappedEnd2 }, fidelity: SpanMapFidelity.Exact };
        }
        return { range: targetRange(segment, reverse), fidelity: SpanMapFidelity.Atom };
      }
      const position = insertionPoint(segments, startIndex, reverse);
      return { range: { pos: position, end: position }, fidelity: SpanMapFidelity.None };
    }
    const mappedStart = mapBoundary(
      segments,
      start,
      startIndex,
      startInside,
      reverse,
      /*high*/
      false
    );
    const mappedEnd = Math.max(mappedStart, mapBoundary(
      segments,
      end,
      endIndex,
      endInside,
      reverse,
      /*high*/
      true
    ));
    return { range: { pos: mappedStart, end: mappedEnd }, fidelity: SpanMapFidelity.Approximate };
  }
  /** Maps one position through an ordered segment index in the direction selected by `reverse`. */
  mapPoint(position, segments, reverse) {
    const [index, inside] = segmentIndexAt(segments, position, reverse);
    if (!inside) {
      return { position: insertionPoint(segments, index, reverse), fidelity: SpanMapFidelity.None };
    }
    const segment = segments[index];
    if (segment.kind === SpanMapKind.Verbatim) {
      return { position: mapVerbatimPosition(segment, position, reverse), fidelity: SpanMapFidelity.Exact };
    }
    return {
      position: reverse ? segment.virtualStart : segment.originalStart,
      fidelity: SpanMapFidelity.Atom
    };
  }
  /** Returns the lazily built original-text interval index. */
  getOriginalIndex() {
    if (this.originalIndex)
      return this.originalIndex;
    const segments = [...this.segments].sort((left, right) => left.originalStart - right.originalStart || left.originalEnd - right.originalEnd || left.virtualStart - right.virtualStart);
    let leafCount = 1;
    while (leafCount < segments.length)
      leafCount *= 2;
    const maxEnds = new Array(2 * leafCount).fill(0);
    for (let i = 0; i < segments.length; i++)
      maxEnds[leafCount + i] = segments[i].originalEnd;
    for (let i = leafCount - 1; i > 0; i--)
      maxEnds[i] = Math.max(maxEnds[2 * i], maxEnds[2 * i + 1]);
    return this.originalIndex = { segments, leafCount, maxEnds };
  }
  virtualRangeSupportsFeature(range, feature) {
    const start = range.pos;
    const end = Math.max(range.end, start);
    if (start === end) {
      const [index2, inside2] = segmentIndexAt(
        this.segments,
        start,
        /*reverse*/
        false
      );
      return inside2 && supportsFeature(this.segments[index2], feature);
    }
    const [startIndex, inside] = segmentIndexAt(
      this.segments,
      start,
      /*reverse*/
      false
    );
    if (!inside)
      return false;
    let index = startIndex;
    let coveredThrough = start;
    while (index < this.segments.length && coveredThrough < end) {
      const segment = this.segments[index];
      if (segment.virtualStart > coveredThrough || segment.virtualEnd <= coveredThrough || !supportsFeature(segment, feature))
        return false;
      coveredThrough = segment.virtualEnd;
      index++;
    }
    return coveredThrough >= end;
  }
};
function originalStartProjections(segments, start, feature) {
  return segments.filter((segment) => supportsFeature(segment, feature)).map((segment) => segment.kind === SpanMapKind.Verbatim ? mapVerbatimPosition(
    segment,
    start,
    /*reverse*/
    true
  ) : segment.virtualStart);
}
function originalEndProjections(segments, end, feature) {
  return segments.filter((segment) => supportsFeature(segment, feature)).map((segment) => segment.kind === SpanMapKind.Verbatim ? mapVerbatimPosition(
    segment,
    end,
    /*reverse*/
    true
  ) : segment.virtualEnd);
}
function originalToVirtualSpansInSegments(segments, start, end, feature) {
  return segments.filter((segment) => supportsFeature(segment, feature)).map((segment) => {
    if (segment.kind === SpanMapKind.Verbatim) {
      const mappedStart = mapVerbatimPosition(
        segment,
        start,
        /*reverse*/
        true
      );
      const mappedEnd = Math.max(mappedStart, mapVerbatimPosition(
        segment,
        end,
        /*reverse*/
        true
      ));
      return { range: { pos: mappedStart, end: mappedEnd }, fidelity: SpanMapFidelity.Exact };
    }
    return { range: { pos: segment.virtualStart, end: segment.virtualEnd }, fidelity: SpanMapFidelity.Atom };
  });
}
function sameOriginalRange(left, right) {
  return left.originalStart === right.originalStart && left.originalEnd === right.originalEnd;
}
function segmentsAtOriginalPosition(index, position) {
  const start = firstOriginalSegmentAtOrAfter(index.segments, position);
  const results = segmentsEndingAtOrAfter(
    index,
    start,
    position,
    /*includeEnd*/
    false
  );
  const end = firstOriginalSegmentAfter(index.segments, position);
  results.push(...index.segments.slice(start, end));
  return results.length > 0 ? results : void 0;
}
function segmentsEndingAtOrAfter(index, limit, position, includeEnd) {
  const results = [];
  collectSegmentsEndingAtOrAfter(index, 1, 0, index.leafCount, limit, position, includeEnd, results);
  return results;
}
function collectSegmentsEndingAtOrAfter(index, node, start, end, limit, position, includeEnd, results) {
  const maxEnd = index.maxEnds[node];
  if (start >= limit || maxEnd < position || !includeEnd && maxEnd === position)
    return;
  if (end - start === 1) {
    results.push(index.segments[start]);
    return;
  }
  const middle = start + (end - start >>> 1);
  collectSegmentsEndingAtOrAfter(index, 2 * node, start, middle, limit, position, includeEnd, results);
  collectSegmentsEndingAtOrAfter(index, 2 * node + 1, middle, end, limit, position, includeEnd, results);
}
function firstOriginalSegmentAtOrAfter(segments, position) {
  let low = 0;
  let high = segments.length;
  while (low < high) {
    const middle = low + high >>> 1;
    if (segments[middle].originalStart < position)
      low = middle + 1;
    else
      high = middle;
  }
  return low;
}
function firstOriginalSegmentAfter(segments, position) {
  let low = 0;
  let high = segments.length;
  while (low < high) {
    const middle = low + high >>> 1;
    if (segments[middle].originalStart <= position)
      low = middle + 1;
    else
      high = middle;
  }
  return low;
}
function segmentGroupsAtOriginalPosition(index, position) {
  const limit = firstOriginalSegmentAfter(index.segments, position);
  const segments = segmentsEndingAtOrAfter(
    index,
    limit,
    position,
    /*includeEnd*/
    true
  );
  const groups = [];
  for (let start = 0; start < segments.length; ) {
    let end = start + 1;
    while (end < segments.length && sameOriginalRange(segments[start], segments[end]))
      end++;
    const segment = segments[start];
    if (position <= segment.originalEnd) {
      groups.push({
        segments: segments.slice(start, end),
        atEnd: position === segment.originalEnd && position !== segment.originalStart
      });
    }
    start = end;
  }
  return groups;
}
function supportsFeature(segment, feature) {
  return (segment.features & feature) !== 0;
}
function segmentIndexAt(segments, position, reverse) {
  let low = 0;
  let high = segments.length;
  while (low < high) {
    const middle = low + high >>> 1;
    const start = reverse ? segments[middle].originalStart : segments[middle].virtualStart;
    if (start < position)
      low = middle + 1;
    else
      high = middle;
  }
  if (low < segments.length && (reverse ? segments[low].originalStart : segments[low].virtualStart) === position) {
    return [low, true];
  }
  const previous = low - 1;
  if (previous >= 0) {
    const end = reverse ? segments[previous].originalEnd : segments[previous].virtualEnd;
    if (position < end || previous === segments.length - 1 && position === end)
      return [previous, true];
  }
  return [previous, false];
}
function insertionPoint(segments, previous, reverse) {
  if (previous < 0)
    return 0;
  return reverse ? segments[previous].virtualEnd : segments[previous].originalEnd;
}
function mapVerbatimPosition(segment, position, reverse) {
  const sourceStart = reverse ? segment.originalStart : segment.virtualStart;
  const targetStart = reverse ? segment.virtualStart : segment.originalStart;
  const targetEnd = reverse ? segment.virtualEnd : segment.originalEnd;
  return clamp(targetStart + position - sourceStart, targetStart, targetEnd);
}
function mapBoundary(segments, position, index, inside, reverse, high) {
  if (!inside)
    return insertionPoint(segments, index, reverse);
  const segment = segments[index];
  if (segment.kind === SpanMapKind.Verbatim)
    return mapVerbatimPosition(segment, position, reverse);
  if (reverse)
    return high ? segment.virtualEnd : segment.virtualStart;
  return high ? segment.originalEnd : segment.originalStart;
}
function targetRange(segment, reverse) {
  return reverse ? { pos: segment.virtualStart, end: segment.virtualEnd } : { pos: segment.originalStart, end: segment.originalEnd };
}
function clamp(value, low, high) {
  return Math.max(low, Math.min(value, high));
}

// packages/typescript-hooks/node_modules/typescript/dist/api/node/protocol.generated.js
var childProperties = {
  [SyntaxKind.QualifiedName]: ["left", "right"],
  [SyntaxKind.ComputedPropertyName]: ["expression"],
  [SyntaxKind.Decorator]: ["expression"],
  [SyntaxKind.IfStatement]: ["expression", "thenStatement", "elseStatement"],
  [SyntaxKind.DoStatement]: ["statement", "expression"],
  [SyntaxKind.WhileStatement]: ["expression", "statement"],
  [SyntaxKind.ForStatement]: ["initializer", "condition", "incrementor", "statement"],
  [SyntaxKind.ForInStatement]: ["awaitModifier", "initializer", "expression", "statement"],
  [SyntaxKind.ForOfStatement]: ["awaitModifier", "initializer", "expression", "statement"],
  [SyntaxKind.BreakStatement]: ["label"],
  [SyntaxKind.ContinueStatement]: ["label"],
  [SyntaxKind.ReturnStatement]: ["expression"],
  [SyntaxKind.WithStatement]: ["expression", "statement"],
  [SyntaxKind.SwitchStatement]: ["expression", "caseBlock"],
  [SyntaxKind.CaseBlock]: ["clauses"],
  [SyntaxKind.CaseClause]: ["expression", "statements"],
  [SyntaxKind.DefaultClause]: ["statements"],
  [SyntaxKind.ThrowStatement]: ["expression"],
  [SyntaxKind.TryStatement]: ["tryBlock", "catchClause", "finallyBlock"],
  [SyntaxKind.CatchClause]: ["variableDeclaration", "block"],
  [SyntaxKind.LabeledStatement]: ["label", "statement"],
  [SyntaxKind.ExpressionStatement]: ["expression"],
  [SyntaxKind.Block]: ["statements"],
  [SyntaxKind.VariableStatement]: ["modifiers", "declarationList"],
  [SyntaxKind.VariableDeclaration]: ["name", "exclamationToken", "type", "initializer"],
  [SyntaxKind.VariableDeclarationList]: ["declarations"],
  [SyntaxKind.ObjectBindingPattern]: ["elements"],
  [SyntaxKind.ArrayBindingPattern]: ["elements"],
  [SyntaxKind.Parameter]: ["modifiers", "dotDotDotToken", "name", "questionToken", "type", "initializer"],
  [SyntaxKind.BindingElement]: ["dotDotDotToken", "propertyName", "name", "initializer"],
  [SyntaxKind.MissingDeclaration]: ["modifiers"],
  [SyntaxKind.FunctionDeclaration]: ["modifiers", "asteriskToken", "name", "typeParameters", "parameters", "type", "body"],
  [SyntaxKind.ClassDeclaration]: ["modifiers", "name", "typeParameters", "heritageClauses", "members"],
  [SyntaxKind.ClassExpression]: ["modifiers", "name", "typeParameters", "heritageClauses", "members"],
  [SyntaxKind.HeritageClause]: ["types"],
  [SyntaxKind.InterfaceDeclaration]: ["modifiers", "name", "typeParameters", "heritageClauses", "members"],
  [SyntaxKind.TypeAliasDeclaration]: ["modifiers", "name", "typeParameters", "type"],
  [SyntaxKind.JSTypeAliasDeclaration]: ["modifiers", "name", "typeParameters", "type"],
  [SyntaxKind.EnumMember]: ["name", "initializer"],
  [SyntaxKind.EnumDeclaration]: ["modifiers", "name", "members"],
  [SyntaxKind.ModuleBlock]: ["statements"],
  [SyntaxKind.ImportDeclaration]: ["modifiers", "importClause", "moduleSpecifier", "attributes"],
  [SyntaxKind.JSImportDeclaration]: ["modifiers", "importClause", "moduleSpecifier", "attributes"],
  [SyntaxKind.ExternalModuleReference]: ["expression"],
  [SyntaxKind.NamespaceImport]: ["name"],
  [SyntaxKind.NamedImports]: ["elements"],
  [SyntaxKind.ExportAssignment]: ["modifiers", "type", "expression"],
  [SyntaxKind.NamespaceExportDeclaration]: ["modifiers", "name"],
  [SyntaxKind.NamespaceExport]: ["name"],
  [SyntaxKind.NamedExports]: ["elements"],
  [SyntaxKind.ExportSpecifier]: ["propertyName", "name"],
  [SyntaxKind.CallSignature]: ["typeParameters", "parameters", "type"],
  [SyntaxKind.ConstructSignature]: ["typeParameters", "parameters", "type"],
  [SyntaxKind.Constructor]: ["modifiers", "typeParameters", "parameters", "type", "body"],
  [SyntaxKind.GetAccessor]: ["modifiers", "name", "typeParameters", "parameters", "type", "body"],
  [SyntaxKind.SetAccessor]: ["modifiers", "name", "typeParameters", "parameters", "type", "body"],
  [SyntaxKind.IndexSignature]: ["modifiers", "parameters", "type"],
  [SyntaxKind.MethodSignature]: ["modifiers", "name", "postfixToken", "typeParameters", "parameters", "type"],
  [SyntaxKind.MethodDeclaration]: ["modifiers", "asteriskToken", "name", "postfixToken", "typeParameters", "parameters", "type", "body"],
  [SyntaxKind.PropertySignature]: ["modifiers", "name", "postfixToken", "type", "initializer"],
  [SyntaxKind.PropertyDeclaration]: ["modifiers", "name", "postfixToken", "type", "initializer"],
  [SyntaxKind.ClassStaticBlockDeclaration]: ["modifiers", "body"],
  [SyntaxKind.BinaryExpression]: ["modifiers", "left", "type", "operatorToken", "right"],
  [SyntaxKind.PrefixUnaryExpression]: ["operand"],
  [SyntaxKind.PostfixUnaryExpression]: ["operand"],
  [SyntaxKind.YieldExpression]: ["asteriskToken", "expression"],
  [SyntaxKind.ArrowFunction]: ["modifiers", "typeParameters", "parameters", "type", "equalsGreaterThanToken", "body"],
  [SyntaxKind.FunctionExpression]: ["modifiers", "asteriskToken", "name", "typeParameters", "parameters", "type", "body"],
  [SyntaxKind.AsExpression]: ["expression", "type"],
  [SyntaxKind.SatisfiesExpression]: ["expression", "type"],
  [SyntaxKind.ConditionalExpression]: ["condition", "questionToken", "whenTrue", "colonToken", "whenFalse"],
  [SyntaxKind.PropertyAccessExpression]: ["expression", "questionDotToken", "name"],
  [SyntaxKind.ElementAccessExpression]: ["expression", "questionDotToken", "argumentExpression"],
  [SyntaxKind.CallExpression]: ["expression", "questionDotToken", "typeArguments", "arguments"],
  [SyntaxKind.NewExpression]: ["expression", "typeArguments", "arguments"],
  [SyntaxKind.MetaProperty]: ["name"],
  [SyntaxKind.NonNullExpression]: ["expression"],
  [SyntaxKind.SpreadElement]: ["expression"],
  [SyntaxKind.TemplateExpression]: ["head", "templateSpans"],
  [SyntaxKind.TemplateSpan]: ["expression", "literal"],
  [SyntaxKind.TaggedTemplateExpression]: ["tag", "questionDotToken", "typeArguments", "template"],
  [SyntaxKind.ParenthesizedExpression]: ["expression"],
  [SyntaxKind.ArrayLiteralExpression]: ["elements"],
  [SyntaxKind.ObjectLiteralExpression]: ["properties"],
  [SyntaxKind.SpreadAssignment]: ["expression"],
  [SyntaxKind.PropertyAssignment]: ["modifiers", "name", "postfixToken", "type", "initializer"],
  [SyntaxKind.ShorthandPropertyAssignment]: ["modifiers", "name", "postfixToken", "type", "equalsToken", "objectAssignmentInitializer"],
  [SyntaxKind.DeleteExpression]: ["expression"],
  [SyntaxKind.TypeOfExpression]: ["expression"],
  [SyntaxKind.VoidExpression]: ["expression"],
  [SyntaxKind.AwaitExpression]: ["expression"],
  [SyntaxKind.TypeAssertionExpression]: ["type", "expression"],
  [SyntaxKind.UnionType]: ["types"],
  [SyntaxKind.IntersectionType]: ["types"],
  [SyntaxKind.ConditionalType]: ["checkType", "extendsType", "trueType", "falseType"],
  [SyntaxKind.TypeOperator]: ["type"],
  [SyntaxKind.InferType]: ["typeParameter"],
  [SyntaxKind.ArrayType]: ["elementType"],
  [SyntaxKind.IndexedAccessType]: ["objectType", "indexType"],
  [SyntaxKind.TypeReference]: ["typeName", "typeArguments"],
  [SyntaxKind.ExpressionWithTypeArguments]: ["expression", "typeArguments"],
  [SyntaxKind.LiteralType]: ["literal"],
  [SyntaxKind.TypePredicate]: ["assertsModifier", "parameterName", "type"],
  [SyntaxKind.ImportAttribute]: ["name", "value"],
  [SyntaxKind.ImportAttributes]: ["attributes"],
  [SyntaxKind.TypeQuery]: ["exprName", "typeArguments"],
  [SyntaxKind.MappedType]: ["readonlyToken", "typeParameter", "nameType", "questionToken", "type", "members"],
  [SyntaxKind.TypeLiteral]: ["members"],
  [SyntaxKind.TupleType]: ["elements"],
  [SyntaxKind.NamedTupleMember]: ["dotDotDotToken", "name", "questionToken", "type"],
  [SyntaxKind.OptionalType]: ["type"],
  [SyntaxKind.RestType]: ["type"],
  [SyntaxKind.ParenthesizedType]: ["type"],
  [SyntaxKind.FunctionType]: ["typeParameters", "parameters", "type"],
  [SyntaxKind.ConstructorType]: ["modifiers", "typeParameters", "parameters", "type"],
  [SyntaxKind.TemplateLiteralType]: ["head", "templateSpans"],
  [SyntaxKind.TemplateLiteralTypeSpan]: ["type", "literal"],
  [SyntaxKind.SyntheticExpression]: ["tupleNameSource"],
  [SyntaxKind.PartiallyEmittedExpression]: ["expression"],
  [SyntaxKind.JsxElement]: ["openingElement", "children", "closingElement"],
  [SyntaxKind.JsxAttributes]: ["properties"],
  [SyntaxKind.JsxNamespacedName]: ["namespace", "name"],
  [SyntaxKind.JsxOpeningElement]: ["tagName", "typeArguments", "attributes"],
  [SyntaxKind.JsxSelfClosingElement]: ["tagName", "typeArguments", "attributes"],
  [SyntaxKind.JsxFragment]: ["openingFragment", "children", "closingFragment"],
  [SyntaxKind.JsxAttribute]: ["name", "initializer"],
  [SyntaxKind.JsxSpreadAttribute]: ["expression"],
  [SyntaxKind.JsxClosingElement]: ["tagName"],
  [SyntaxKind.JsxExpression]: ["dotDotDotToken", "expression"],
  [SyntaxKind.SyntaxList]: ["children"],
  [SyntaxKind.JSDoc]: ["comment", "tags"],
  [SyntaxKind.JSDocTypeExpression]: ["type"],
  [SyntaxKind.JSDocNonNullableType]: ["type"],
  [SyntaxKind.JSDocNullableType]: ["type"],
  [SyntaxKind.JSDocVariadicType]: ["type"],
  [SyntaxKind.JSDocOptionalType]: ["type"],
  [SyntaxKind.JSDocTypeTag]: ["tagName", "typeExpression", "comment"],
  [SyntaxKind.JSDocUnknownTag]: ["tagName", "comment"],
  [SyntaxKind.JSDocTemplateTag]: ["tagName", "constraint", "typeParameters", "comment"],
  [SyntaxKind.JSDocReturnTag]: ["tagName", "typeExpression", "comment"],
  [SyntaxKind.JSDocPublicTag]: ["tagName", "comment"],
  [SyntaxKind.JSDocPrivateTag]: ["tagName", "comment"],
  [SyntaxKind.JSDocProtectedTag]: ["tagName", "comment"],
  [SyntaxKind.JSDocReadonlyTag]: ["tagName", "comment"],
  [SyntaxKind.JSDocOverrideTag]: ["tagName", "comment"],
  [SyntaxKind.JSDocDeprecatedTag]: ["tagName", "comment"],
  [SyntaxKind.JSDocSeeTag]: ["tagName", "nameExpression", "comment"],
  [SyntaxKind.JSDocImplementsTag]: ["tagName", "className", "comment"],
  [SyntaxKind.JSDocAugmentsTag]: ["tagName", "className", "comment"],
  [SyntaxKind.JSDocSatisfiesTag]: ["tagName", "typeExpression", "comment"],
  [SyntaxKind.JSDocThrowsTag]: ["tagName", "typeExpression", "comment"],
  [SyntaxKind.JSDocThisTag]: ["tagName", "typeExpression", "comment"],
  [SyntaxKind.JSDocImportTag]: ["tagName", "importClause", "moduleSpecifier", "attributes", "comment"],
  [SyntaxKind.JSDocCallbackTag]: ["tagName", "typeExpression", "name", "comment"],
  [SyntaxKind.JSDocOverloadTag]: ["tagName", "typeExpression", "comment"],
  [SyntaxKind.JSDocTypedefTag]: ["tagName", "typeExpression", "name", "comment"],
  [SyntaxKind.JSDocSignature]: ["typeParameters", "parameters", "type"],
  [SyntaxKind.JSDocNameReference]: ["name"],
  [SyntaxKind.SourceFile]: ["statements", "endOfFileToken"],
  [SyntaxKind.ModuleDeclaration]: ["modifiers", "name", "attributes", "body"],
  [SyntaxKind.ImportEqualsDeclaration]: ["modifiers", "name", "moduleReference"],
  [SyntaxKind.ExportDeclaration]: ["modifiers", "exportClause", "moduleSpecifier", "attributes"],
  [SyntaxKind.ImportType]: ["argument", "attributes", "qualifier", "typeArguments"],
  [SyntaxKind.ImportClause]: ["name", "namedBindings"],
  [SyntaxKind.ImportSpecifier]: ["propertyName", "name"],
  [SyntaxKind.JSDocLink]: ["name"],
  [SyntaxKind.JSDocLinkPlain]: ["name"],
  [SyntaxKind.JSDocLinkCode]: ["name"],
  [SyntaxKind.TypeParameter]: ["modifiers", "name", "constraint", "expression", "defaultType"],
  [SyntaxKind.SyntheticReferenceExpression]: ["expression", "thisArg"],
  [SyntaxKind.JSDocTypeLiteral]: ["jsdocPropertyTags"],
  [SyntaxKind.JSDocParameterTag]: ["tagName", "name", "typeExpression", "comment"],
  [SyntaxKind.JSDocPropertyTag]: ["tagName", "name", "typeExpression", "comment"]
};
var singleChildNodePropertyNames = {
  [SyntaxKind.ComputedPropertyName]: "expression",
  [SyntaxKind.Decorator]: "expression",
  [SyntaxKind.BreakStatement]: "label",
  [SyntaxKind.ContinueStatement]: "label",
  [SyntaxKind.ReturnStatement]: "expression",
  [SyntaxKind.CaseBlock]: "clauses",
  [SyntaxKind.DefaultClause]: "statements",
  [SyntaxKind.ThrowStatement]: "expression",
  [SyntaxKind.ExpressionStatement]: "expression",
  [SyntaxKind.Block]: "statements",
  [SyntaxKind.VariableDeclarationList]: "declarations",
  [SyntaxKind.ObjectBindingPattern]: "elements",
  [SyntaxKind.ArrayBindingPattern]: "elements",
  [SyntaxKind.MissingDeclaration]: "modifiers",
  [SyntaxKind.HeritageClause]: "types",
  [SyntaxKind.ModuleBlock]: "statements",
  [SyntaxKind.ExternalModuleReference]: "expression",
  [SyntaxKind.NamespaceImport]: "name",
  [SyntaxKind.NamedImports]: "elements",
  [SyntaxKind.NamespaceExport]: "name",
  [SyntaxKind.NamedExports]: "elements",
  [SyntaxKind.PrefixUnaryExpression]: "operand",
  [SyntaxKind.PostfixUnaryExpression]: "operand",
  [SyntaxKind.MetaProperty]: "name",
  [SyntaxKind.NonNullExpression]: "expression",
  [SyntaxKind.SpreadElement]: "expression",
  [SyntaxKind.ParenthesizedExpression]: "expression",
  [SyntaxKind.ArrayLiteralExpression]: "elements",
  [SyntaxKind.ObjectLiteralExpression]: "properties",
  [SyntaxKind.SpreadAssignment]: "expression",
  [SyntaxKind.DeleteExpression]: "expression",
  [SyntaxKind.TypeOfExpression]: "expression",
  [SyntaxKind.VoidExpression]: "expression",
  [SyntaxKind.AwaitExpression]: "expression",
  [SyntaxKind.UnionType]: "types",
  [SyntaxKind.IntersectionType]: "types",
  [SyntaxKind.TypeOperator]: "type",
  [SyntaxKind.InferType]: "typeParameter",
  [SyntaxKind.ArrayType]: "elementType",
  [SyntaxKind.LiteralType]: "literal",
  [SyntaxKind.ImportAttributes]: "attributes",
  [SyntaxKind.TypeLiteral]: "members",
  [SyntaxKind.TupleType]: "elements",
  [SyntaxKind.OptionalType]: "type",
  [SyntaxKind.RestType]: "type",
  [SyntaxKind.ParenthesizedType]: "type",
  [SyntaxKind.SyntheticExpression]: "tupleNameSource",
  [SyntaxKind.PartiallyEmittedExpression]: "expression",
  [SyntaxKind.JsxAttributes]: "properties",
  [SyntaxKind.JsxSpreadAttribute]: "expression",
  [SyntaxKind.JsxClosingElement]: "tagName",
  [SyntaxKind.SyntaxList]: "children",
  [SyntaxKind.JSDocTypeExpression]: "type",
  [SyntaxKind.JSDocNonNullableType]: "type",
  [SyntaxKind.JSDocNullableType]: "type",
  [SyntaxKind.JSDocVariadicType]: "type",
  [SyntaxKind.JSDocOptionalType]: "type",
  [SyntaxKind.JSDocNameReference]: "name",
  [SyntaxKind.JSDocLink]: "name",
  [SyntaxKind.JSDocLinkPlain]: "name",
  [SyntaxKind.JSDocLinkCode]: "name",
  [SyntaxKind.JSDocTypeLiteral]: "jsdocPropertyTags"
};

// packages/typescript-hooks/node_modules/typescript/dist/api/node/protocol.js
var PROTOCOL_VERSION = 9;
var HEADER_OFFSET_METADATA = 0;
var HEADER_OFFSET_HASH_LO0 = 4;
var HEADER_OFFSET_HASH_LO1 = 8;
var HEADER_OFFSET_HASH_HI0 = 12;
var HEADER_OFFSET_HASH_HI1 = 16;
var HEADER_OFFSET_PARSE_OPTIONS = 20;
var HEADER_OFFSET_STRING_TABLE_OFFSETS = 24;
var HEADER_OFFSET_STRING_TABLE = 28;
var HEADER_OFFSET_EXTENDED_DATA = 32;
var HEADER_OFFSET_STRUCTURED_DATA = 36;
var HEADER_OFFSET_NODES = 40;
var HEADER_OFFSET_SOURCE_FILE_ID = 44;
var HEADER_OFFSET_SOURCE_FILE_LEASE = 52;
var HEADER_SIZE = 64;
var NODE_LEN = 28;
var NODE_OFFSET_KIND = 0;
var NODE_OFFSET_POS = 4;
var NODE_OFFSET_END = 8;
var NODE_OFFSET_NEXT = 12;
var NODE_OFFSET_PARENT = 16;
var NODE_OFFSET_DATA = 20;
var NODE_OFFSET_FLAGS = 24;
var KIND_NODE_LIST = 4294967295;
var NODE_DATA_TYPE_CHILDREN = 0;
var NODE_DATA_TYPE_STRING = 1073741824;
var NODE_DATA_TYPE_EXTENDED = 2147483648;

// packages/typescript-hooks/node_modules/typescript/dist/api/node/encoder.generated.js
function getNodeDataType(kind) {
  switch (kind) {
    case SyntaxKind.Identifier:
    case SyntaxKind.PrivateIdentifier:
    case SyntaxKind.JsxText:
    case SyntaxKind.JSDocText:
    case SyntaxKind.JSDocLink:
    case SyntaxKind.JSDocLinkPlain:
    case SyntaxKind.JSDocLinkCode:
      return NODE_DATA_TYPE_STRING;
    case SyntaxKind.StringLiteral:
    case SyntaxKind.NumericLiteral:
    case SyntaxKind.BigIntLiteral:
    case SyntaxKind.RegularExpressionLiteral:
    case SyntaxKind.NoSubstitutionTemplateLiteral:
    case SyntaxKind.TemplateHead:
    case SyntaxKind.TemplateMiddle:
    case SyntaxKind.TemplateTail:
    case SyntaxKind.SourceFile:
      return NODE_DATA_TYPE_EXTENDED;
    default:
      return NODE_DATA_TYPE_CHILDREN;
  }
}
function getNodeCommonData(node) {
  switch (node.kind) {
    case SyntaxKind.Block:
      return (node.multiLine ? 1 : 0) << 24;
    case SyntaxKind.HeritageClause:
      return (node.token === SyntaxKind.ImplementsKeyword ? 1 : 0) << 24;
    case SyntaxKind.ExportAssignment:
      return (node.isExportEquals ? 1 : 0) << 24;
    case SyntaxKind.ExportSpecifier:
      return (node.isTypeOnly ? 1 : 0) << 24;
    case SyntaxKind.PrefixUnaryExpression:
      return (node.operator === SyntaxKind.MinusToken ? 1 : node.operator === SyntaxKind.TildeToken ? 2 : node.operator === SyntaxKind.ExclamationToken ? 3 : node.operator === SyntaxKind.PlusPlusToken ? 4 : node.operator === SyntaxKind.MinusMinusToken ? 5 : 0) << 24;
    case SyntaxKind.PostfixUnaryExpression:
      return (node.operator === SyntaxKind.MinusMinusToken ? 1 : 0) << 24;
    case SyntaxKind.MetaProperty:
      return (node.keywordToken === SyntaxKind.NewKeyword ? 1 : 0) << 24;
    case SyntaxKind.ArrayLiteralExpression:
      return (node.multiLine ? 1 : 0) << 24;
    case SyntaxKind.ObjectLiteralExpression:
      return (node.multiLine ? 1 : 0) << 24;
    case SyntaxKind.TypeOperator:
      return (node.operator === SyntaxKind.ReadonlyKeyword ? 1 : node.operator === SyntaxKind.UniqueKeyword ? 2 : 0) << 24;
    case SyntaxKind.ImportAttributes:
      return (node.multiLine ? 1 : 0) << 24 | (node.token === SyntaxKind.AssertKeyword ? 1 : 0) << 25;
    case SyntaxKind.JsxText:
      return (node.containsOnlyTriviaWhiteSpaces ? 1 : 0) << 24;
    case SyntaxKind.ModuleDeclaration:
      return (node.keyword === SyntaxKind.NamespaceKeyword ? 1 : 0) << 24;
    case SyntaxKind.ImportEqualsDeclaration:
      return (node.isTypeOnly ? 1 : 0) << 24;
    case SyntaxKind.ExportDeclaration:
      return (node.isTypeOnly ? 1 : 0) << 24;
    case SyntaxKind.ImportType:
      return (node.isTypeOf ? 1 : 0) << 24;
    case SyntaxKind.ImportClause:
      return (node.phaseModifier === SyntaxKind.TypeKeyword ? 1 : node.phaseModifier === SyntaxKind.DeferKeyword ? 2 : node.phaseModifier === SyntaxKind.SourceKeyword ? 3 : 0) << 24;
    case SyntaxKind.ImportSpecifier:
      return (node.isTypeOnly ? 1 : 0) << 24;
    case SyntaxKind.JSDocTypeLiteral:
      return (node.isArrayType ? 1 : 0) << 24;
    case SyntaxKind.JSDocParameterTag:
    case SyntaxKind.JSDocPropertyTag:
      return (node.isBracketed ? 1 : 0) << 24 | (node.isNameFirst ? 1 : 0) << 25;
  }
  return 0;
}

// packages/typescript-hooks/node_modules/typescript/dist/api/node/wtf8.js
var surrogateLeadByte = 237;
var surrogateSecondByteMin = 160;
var surrogateSecondByteMax = 191;
var continuationByteMin = 128;
var continuationByteMax = 191;
var textEncoder = new TextEncoder();
var replacementCharacterUtf8 = new Uint8Array([239, 191, 189]);
var loneSurrogateRegExp = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;
var shortStringLength = 64;
function isWtf8Surrogate(bytes, index) {
  return index + 2 < bytes.length && bytes[index] === surrogateLeadByte && bytes[index + 1] >= surrogateSecondByteMin && bytes[index + 1] <= surrogateSecondByteMax && bytes[index + 2] >= continuationByteMin && bytes[index + 2] <= continuationByteMax;
}
function getSurrogateCodeUnit(bytes, index) {
  return 53248 | (bytes[index + 1] & 63) << 6 | bytes[index + 2] & 63;
}
function hasSurrogateLeadByte(bytes) {
  return bytes.includes(surrogateLeadByte);
}
function hasReplacementCharacter(bytes) {
  for (let i = bytes.indexOf(replacementCharacterUtf8[0]); i !== -1 && i + 2 < bytes.length; i = bytes.indexOf(replacementCharacterUtf8[0], i + 1)) {
    if (bytes[i + 1] === replacementCharacterUtf8[1] && bytes[i + 2] === replacementCharacterUtf8[2]) {
      return true;
    }
  }
  return false;
}
function toUint8Array(input) {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return new Uint8Array(input);
}
function encodeWtf8(text) {
  if (text.length > shortStringLength) {
    const utf8 = textEncoder.encode(text);
    if (!hasReplacementCharacter(utf8) || !loneSurrogateRegExp.test(text)) {
      return utf8;
    }
  }
  let byteLength = 0;
  for (let i = 0; i < text.length; i++) {
    const codeUnit = text.charCodeAt(i);
    if (codeUnit < 128) {
      byteLength++;
    } else if (codeUnit < 2048) {
      byteLength += 2;
    } else if (codeUnit >= 55296 && codeUnit <= 56319 && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 56320 && low <= 57343) {
        byteLength += 4;
        i++;
      } else {
        byteLength += 3;
      }
    } else {
      byteLength += 3;
    }
  }
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (let i = 0; i < text.length; i++) {
    const codeUnit = text.charCodeAt(i);
    if (codeUnit < 128) {
      bytes[offset++] = codeUnit;
    } else if (codeUnit < 2048) {
      bytes[offset++] = 192 | codeUnit >> 6;
      bytes[offset++] = 128 | codeUnit & 63;
    } else if (codeUnit >= 55296 && codeUnit <= 56319 && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 56320 && low <= 57343) {
        const codePoint = 65536 + (codeUnit - 55296 << 10) + (low - 56320);
        bytes[offset++] = 240 | codePoint >> 18;
        bytes[offset++] = 128 | codePoint >> 12 & 63;
        bytes[offset++] = 128 | codePoint >> 6 & 63;
        bytes[offset++] = 128 | codePoint & 63;
        i++;
        continue;
      }
      bytes[offset++] = 224 | codeUnit >> 12;
      bytes[offset++] = 128 | codeUnit >> 6 & 63;
      bytes[offset++] = 128 | codeUnit & 63;
    } else {
      bytes[offset++] = 224 | codeUnit >> 12;
      bytes[offset++] = 128 | codeUnit >> 6 & 63;
      bytes[offset++] = 128 | codeUnit & 63;
    }
  }
  return bytes;
}
var Wtf8Decoder = class extends TextDecoder {
  decode(input, options) {
    if (input == void 0) {
      return super.decode(
        /*input*/
        void 0,
        options
      );
    }
    const bytes = toUint8Array(input);
    if (!hasSurrogateLeadByte(bytes)) {
      return super.decode(bytes, options);
    }
    const parts = [];
    let segmentStart = 0;
    for (let i = 0; i < bytes.length; i++) {
      if (!isWtf8Surrogate(bytes, i)) {
        continue;
      }
      if (segmentStart < i) {
        parts.push(super.decode(bytes.subarray(segmentStart, i), options));
      }
      parts.push(String.fromCharCode(getSurrogateCodeUnit(bytes, i)));
      i += 2;
      segmentStart = i + 1;
    }
    if (segmentStart === 0) {
      return super.decode(bytes, options);
    }
    if (segmentStart < bytes.length) {
      parts.push(super.decode(bytes.subarray(segmentStart), options));
    }
    return parts.join("");
  }
};

// packages/typescript-hooks/node_modules/typescript/dist/api/node/msgpack.js
var MSGPACK_FIXARRAY3 = 147;
var MSGPACK_BIN8 = 196;
var MSGPACK_BIN16 = 197;
var MSGPACK_BIN32 = 198;
var MSGPACK_UINT8 = 204;
function binHeaderSize(len) {
  if (len < 256)
    return 2;
  if (len < 65536)
    return 3;
  return 5;
}
function writeBinHeader(buf, off, len) {
  if (len < 256) {
    buf[off++] = MSGPACK_BIN8;
    buf[off++] = len;
  } else if (len < 65536) {
    buf[off++] = MSGPACK_BIN16;
    buf[off++] = len >>> 8 & 255;
    buf[off++] = len & 255;
  } else {
    buf[off++] = MSGPACK_BIN32;
    buf[off++] = len >>> 24 & 255;
    buf[off++] = len >>> 16 & 255;
    buf[off++] = len >>> 8 & 255;
    buf[off++] = len & 255;
  }
  return off;
}
var decoder = new Wtf8Decoder();
var MsgpackWriter = class {
  buf;
  view;
  pos;
  constructor(initialSize = 256) {
    this.buf = new Uint8Array(initialSize);
    this.view = new DataView(this.buf.buffer);
    this.pos = 0;
  }
  ensure(n) {
    if (this.pos + n > this.buf.length) {
      let newSize = this.buf.length * 2;
      while (newSize < this.pos + n)
        newSize *= 2;
      const next = new Uint8Array(newSize);
      next.set(this.buf);
      this.buf = next;
      this.view = new DataView(this.buf.buffer);
    }
  }
  writeArrayHeader(length) {
    if (length <= 15) {
      this.ensure(1);
      this.buf[this.pos++] = 144 | length;
    } else if (length <= 65535) {
      this.ensure(3);
      this.buf[this.pos++] = 220;
      this.view.setUint16(this.pos, length, false);
      this.pos += 2;
    } else {
      this.ensure(5);
      this.buf[this.pos++] = 221;
      this.view.setUint32(this.pos, length, false);
      this.pos += 4;
    }
  }
  writeUint(value) {
    if (value <= 127) {
      this.ensure(1);
      this.buf[this.pos++] = value;
    } else if (value <= 255) {
      this.ensure(2);
      this.buf[this.pos++] = 204;
      this.buf[this.pos++] = value;
    } else if (value <= 65535) {
      this.ensure(3);
      this.buf[this.pos++] = 205;
      this.view.setUint16(this.pos, value, false);
      this.pos += 2;
    } else {
      this.ensure(5);
      this.buf[this.pos++] = 206;
      this.view.setUint32(this.pos, value, false);
      this.pos += 4;
    }
  }
  writeString(str) {
    const encoded = encodeWtf8(str);
    const len = encoded.length;
    if (len <= 31) {
      this.ensure(1 + len);
      this.buf[this.pos++] = 160 | len;
    } else if (len <= 255) {
      this.ensure(2 + len);
      this.buf[this.pos++] = 217;
      this.buf[this.pos++] = len;
    } else if (len <= 65535) {
      this.ensure(3 + len);
      this.buf[this.pos++] = 218;
      this.view.setUint16(this.pos, len, false);
      this.pos += 2;
    } else {
      this.ensure(5 + len);
      this.buf[this.pos++] = 219;
      this.view.setUint32(this.pos, len, false);
      this.pos += 4;
    }
    this.buf.set(encoded, this.pos);
    this.pos += len;
  }
  writeBool(value) {
    this.ensure(1);
    this.buf[this.pos++] = value ? 195 : 194;
  }
  finish() {
    return this.buf.subarray(0, this.pos);
  }
};
var MsgpackReader = class {
  buf;
  view;
  pos;
  constructor(data, offset = 0) {
    this.buf = data;
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    this.pos = offset;
  }
  readArrayHeader() {
    const byte = this.buf[this.pos++];
    if ((byte & 240) === 144)
      return byte & 15;
    if (byte === 220) {
      const len = this.view.getUint16(
        this.pos,
        /*littleEndian*/
        false
      );
      this.pos += 2;
      return len;
    }
    if (byte === 221) {
      const len = this.view.getUint32(
        this.pos,
        /*littleEndian*/
        false
      );
      this.pos += 4;
      return len;
    }
    throw new Error(`Expected array header, got 0x${byte.toString(16)}`);
  }
  readUint() {
    const byte = this.buf[this.pos++];
    if (byte <= 127)
      return byte;
    if (byte === 204)
      return this.buf[this.pos++];
    if (byte === 205) {
      const val = this.view.getUint16(
        this.pos,
        /*littleEndian*/
        false
      );
      this.pos += 2;
      return val;
    }
    if (byte === 206) {
      const val = this.view.getUint32(
        this.pos,
        /*littleEndian*/
        false
      );
      this.pos += 4;
      return val;
    }
    throw new Error(`Expected uint, got 0x${byte.toString(16)}`);
  }
  readString() {
    const byte = this.buf[this.pos++];
    let len;
    if ((byte & 224) === 160) {
      len = byte & 31;
    } else if (byte === 217) {
      len = this.buf[this.pos++];
    } else if (byte === 218) {
      len = this.view.getUint16(
        this.pos,
        /*littleEndian*/
        false
      );
      this.pos += 2;
    } else if (byte === 219) {
      len = this.view.getUint32(
        this.pos,
        /*littleEndian*/
        false
      );
      this.pos += 4;
    } else {
      throw new Error(`Expected string, got 0x${byte.toString(16)}`);
    }
    const str = decoder.decode(this.buf.subarray(this.pos, this.pos + len));
    this.pos += len;
    return str;
  }
  readBool() {
    const byte = this.buf[this.pos++];
    if (byte === 195)
      return true;
    if (byte === 194)
      return false;
    throw new Error(`Expected bool, got 0x${byte.toString(16)}`);
  }
};

// packages/typescript-hooks/node_modules/typescript/dist/api/node/encoder.js
var NODE_FIELDS = NODE_LEN / 4;
var NODE_FIELD_NEXT = 3;
var NO_STRUCTURED_DATA = 4294967295;
var StringTable = class {
  parts;
  byteLen;
  offsets;
  constructor() {
    this.parts = [];
    this.byteLen = 0;
    this.offsets = [];
  }
  add(text) {
    const index = this.offsets.length;
    const encoded = encodeWtf8(text);
    const offset = this.byteLen;
    this.parts.push(encoded);
    this.byteLen += encoded.length;
    this.offsets.push(offset, offset + encoded.length);
    return index;
  }
  encode() {
    const offsetBytes = new Uint8Array(this.offsets.length * 4);
    const view = new DataView(offsetBytes.buffer);
    for (let i = 0; i < this.offsets.length; i++) {
      view.setUint32(i * 4, this.offsets[i], true);
    }
    const result = new Uint8Array(offsetBytes.length + this.byteLen);
    result.set(offsetBytes, 0);
    let offset = offsetBytes.length;
    for (const part of this.parts) {
      result.set(part, offset);
      offset += part.length;
    }
    return result;
  }
  stringByteLength() {
    return this.byteLen;
  }
  offsetsCount() {
    return this.offsets.length;
  }
};
function getChildrenPropertyMask(node) {
  const kind = node.kind;
  const props = childProperties[kind];
  if (!props) {
    return 0;
  }
  const n = node;
  let mask = 0;
  for (let i = 0; i < props.length; i++) {
    const prop = props[i];
    if (prop !== void 0 && isChildPresent(n[prop])) {
      mask |= 1 << i;
    }
  }
  return mask;
}
function isChildPresent(v) {
  if (v == void 0)
    return false;
  return true;
}
function recordNodeStrings(node, strs) {
  return strs.add(node.text ?? "");
}
function encodeFileReferences(refs, writer) {
  if (!refs || refs.length === 0)
    return NO_STRUCTURED_DATA;
  const offset = writer.finish().length;
  writer.writeArrayHeader(refs.length);
  for (const ref of refs) {
    writer.writeArrayHeader(5);
    writer.writeUint(ref.pos);
    writer.writeUint(ref.end);
    writer.writeString(ref.fileName);
    writer.writeUint(ref.resolutionMode ?? 0);
    writer.writeBool(ref.preserve ?? false);
  }
  return offset;
}
function recordExtendedData(node, strs, extendedData, structuredWriter) {
  const offset = extendedData.length * 4;
  if (node.kind === SyntaxKind.SourceFile) {
    const sf = node;
    const textIndex = strs.add(sf.text);
    const fileNameIndex = strs.add(sf.fileName);
    const pathIndex = strs.add(sf.path);
    const referencedFilesOffset = encodeFileReferences(sf.referencedFiles, structuredWriter);
    const typeRefDirectivesOffset = encodeFileReferences(sf.typeReferenceDirectives, structuredWriter);
    const libRefDirectivesOffset = encodeFileReferences(sf.libReferenceDirectives, structuredWriter);
    extendedData.push(textIndex, fileNameIndex, pathIndex, sf.languageVariant, sf.scriptKind, referencedFilesOffset, typeRefDirectivesOffset, libRefDirectivesOffset, NO_STRUCTURED_DATA, NO_STRUCTURED_DATA, NO_STRUCTURED_DATA, 0, textIndex, NO_STRUCTURED_DATA, NO_STRUCTURED_DATA, NO_STRUCTURED_DATA, NO_STRUCTURED_DATA, NO_STRUCTURED_DATA, NO_STRUCTURED_DATA);
  } else if (node.kind === SyntaxKind.TemplateHead || node.kind === SyntaxKind.TemplateMiddle || node.kind === SyntaxKind.TemplateTail) {
    const tmpl = node;
    const text = tmpl.text ?? "";
    const rawText = tmpl.rawText ?? "";
    const templateFlags = tmpl.templateFlags ?? 0;
    const textIndex = strs.add(text);
    const rawTextIndex = strs.add(rawText);
    extendedData.push(textIndex, rawTextIndex, templateFlags);
  } else {
    const n = node;
    const text = n.text ?? "";
    const tokenFlags = n.tokenFlags ?? 0;
    const textIndex = strs.add(text);
    extendedData.push(textIndex, tokenFlags);
  }
  return offset;
}
function getNodeData(node, strs, extendedData, structuredWriter) {
  const t = getNodeDataType(node.kind);
  const common = getNodeCommonData(node);
  switch (t) {
    case NODE_DATA_TYPE_CHILDREN:
      return t | common | getChildrenPropertyMask(node);
    case NODE_DATA_TYPE_STRING:
      return t | common | recordNodeStrings(node, strs);
    case NODE_DATA_TYPE_EXTENDED:
      return t | common | recordExtendedData(node, strs, extendedData, structuredWriter);
    default:
      throw new Error("unreachable");
  }
}
function getChildPropertiesForNode(node) {
  return childProperties[node.kind];
}
function isNodeArray2(value) {
  return Array.isArray(value) && typeof value.pos === "number" && typeof value.end === "number";
}
function encodeNode(node, onNodeEncoded) {
  const strs = new StringTable();
  const extendedDataValues = [];
  const structuredWriter = new MsgpackWriter();
  const nodeValues = [];
  nodeValues.push(0, 0, 0, 0, 0, 0, 0);
  let nodeCount = 0;
  let parentIndex = 0;
  let prevIndex = 0;
  function visitNode3(node2) {
    nodeCount++;
    const currentIndex = nodeCount;
    if (prevIndex !== 0) {
      nodeValues[prevIndex * NODE_FIELDS + NODE_FIELD_NEXT] = currentIndex;
    }
    const data = getNodeData(node2, strs, extendedDataValues, structuredWriter);
    nodeValues.push(
      node2.kind,
      node2.pos,
      node2.end,
      0,
      // next (filled in later)
      parentIndex,
      data,
      node2.flags
    );
    onNodeEncoded?.(node2, currentIndex);
    const saveParentIndex = parentIndex;
    parentIndex = currentIndex;
    prevIndex = 0;
    visitChildren(node2);
    prevIndex = currentIndex;
    parentIndex = saveParentIndex;
  }
  function visitNodeList(list) {
    if (!list) {
      return;
    }
    nodeCount++;
    const currentIndex = nodeCount;
    if (prevIndex !== 0) {
      nodeValues[prevIndex * NODE_FIELDS + NODE_FIELD_NEXT] = currentIndex;
    }
    nodeValues.push(
      KIND_NODE_LIST,
      list.pos,
      list.end,
      0,
      // next
      parentIndex,
      list.length,
      // data for NodeList is its length
      list.hasTrailingComma ? 1 : 0
    );
    const saveParentIndex = parentIndex;
    parentIndex = currentIndex;
    prevIndex = 0;
    for (const child of list) {
      visitNode3(child);
    }
    prevIndex = currentIndex;
    parentIndex = saveParentIndex;
  }
  function visitChildren(node2) {
    const props = getChildPropertiesForNode(node2);
    const n = node2;
    if (props) {
      for (const propName of props) {
        if (propName === void 0)
          continue;
        const child = n[propName];
        if (child == void 0)
          continue;
        if (isNodeArray2(child)) {
          visitNodeList(child);
        } else {
          visitNode3(child);
        }
      }
    }
  }
  nodeCount++;
  parentIndex++;
  const rootData = getNodeData(node, strs, extendedDataValues, structuredWriter);
  nodeValues.push(node.kind, node.pos, node.end, 0, 0, rootData, node.flags);
  const saveParent = parentIndex;
  prevIndex = 0;
  parentIndex = 1;
  onNodeEncoded?.(node, 1);
  visitChildren(node);
  parentIndex = saveParent;
  const extendedDataBytes = new Uint8Array(extendedDataValues.length * 4);
  const extView = new DataView(extendedDataBytes.buffer);
  for (let i = 0; i < extendedDataValues.length; i++) {
    extView.setUint32(i * 4, extendedDataValues[i], true);
  }
  const structuredDataBytes = structuredWriter.finish();
  const strsBytes = strs.encode();
  const nodesBytes = new Uint8Array(nodeValues.length * 4);
  const nodesView = new DataView(nodesBytes.buffer);
  for (let i = 0; i < nodeValues.length; i++) {
    nodesView.setUint32(i * 4, nodeValues[i] >>> 0, true);
  }
  const offsetStringTableOffsets = HEADER_SIZE;
  const offsetStringTableData = HEADER_SIZE + strs.offsetsCount() * 4;
  const offsetExtendedData = offsetStringTableData + strs.stringByteLength();
  const offsetStructuredData = offsetExtendedData + extendedDataBytes.length;
  const offsetNodes = offsetStructuredData + structuredDataBytes.length;
  const header = new Uint8Array(HEADER_SIZE);
  const headerView = new DataView(header.buffer);
  const metadata = PROTOCOL_VERSION << 24;
  headerView.setUint32(HEADER_OFFSET_METADATA, metadata, true);
  headerView.setUint32(HEADER_OFFSET_STRING_TABLE_OFFSETS, offsetStringTableOffsets, true);
  headerView.setUint32(HEADER_OFFSET_STRING_TABLE, offsetStringTableData, true);
  headerView.setUint32(HEADER_OFFSET_EXTENDED_DATA, offsetExtendedData, true);
  headerView.setUint32(HEADER_OFFSET_STRUCTURED_DATA, offsetStructuredData, true);
  headerView.setUint32(HEADER_OFFSET_NODES, offsetNodes, true);
  const result = new Uint8Array(header.length + strsBytes.length + extendedDataBytes.length + structuredDataBytes.length + nodesBytes.length);
  result.set(header, 0);
  result.set(strsBytes, HEADER_SIZE);
  result.set(extendedDataBytes, offsetExtendedData);
  result.set(structuredDataBytes, offsetStructuredData);
  result.set(nodesBytes, offsetNodes);
  return result;
}
var nodeBuffer = globalThis.Buffer;
var uint8ArrayToBase64 = !!Uint8Array.prototype.toBase64 ? (data) => data.toBase64() : nodeBuffer ? (data) => nodeBuffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64") : (data) => {
  let binary = "";
  for (let i = 0; i < data.length; i += 32768) {
    binary += String.fromCharCode(...data.subarray(i, i + 32768));
  }
  return btoa(binary);
};
var base64ToUint8Array = !!Uint8Array.fromBase64 ? Uint8Array.fromBase64 : nodeBuffer ? (data) => {
  const buffer = nodeBuffer.from(data, "base64");
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
} : (data) => Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
function sourceFileResponseToUint8Array(response) {
  return response ? base64ToUint8Array(response.data) : void 0;
}

// packages/typescript-hooks/node_modules/typescript/dist/api/node/node.infrastructure.js
var popcount8 = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4, 1, 2, 2, 3, 2, 3, 3, 4, 2, 3, 3, 4, 3, 4, 4, 5, 1, 2, 2, 3, 2, 3, 3, 4, 2, 3, 3, 4, 3, 4, 4, 5, 2, 3, 3, 4, 3, 4, 4, 5, 3, 4, 4, 5, 4, 5, 5, 6, 1, 2, 2, 3, 2, 3, 3, 4, 2, 3, 3, 4, 3, 4, 4, 5, 2, 3, 3, 4, 3, 4, 4, 5, 3, 4, 4, 5, 4, 5, 5, 6, 2, 3, 3, 4, 3, 4, 4, 5, 3, 4, 4, 5, 4, 5, 5, 6, 3, 4, 4, 5, 4, 5, 5, 6, 4, 5, 5, 6, 5, 6, 6, 7, 1, 2, 2, 3, 2, 3, 3, 4, 2, 3, 3, 4, 3, 4, 4, 5, 2, 3, 3, 4, 3, 4, 4, 5, 3, 4, 4, 5, 4, 5, 5, 6, 2, 3, 3, 4, 3, 4, 4, 5, 3, 4, 4, 5, 4, 5, 5, 6, 3, 4, 4, 5, 4, 5, 5, 6, 4, 5, 5, 6, 5, 6, 6, 7, 2, 3, 3, 4, 3, 4, 4, 5, 3, 4, 4, 5, 4, 5, 5, 6, 3, 4, 4, 5, 4, 5, 5, 6, 4, 5, 5, 6, 5, 6, 6, 7, 3, 4, 4, 5, 4, 5, 5, 6, 4, 5, 5, 6, 5, 6, 6, 7, 4, 5, 5, 6, 5, 6, 6, 7, 5, 6, 6, 7, 6, 7, 7, 8];
var NODE_DATA_TYPE_MASK = 3221225472;
var NODE_CHILD_MASK = 255;
var NODE_STRING_INDEX_MASK = 16777215;
var NODE_EXTENDED_DATA_MASK = 16777215;
function readSourceFileHash(data) {
  const lo0 = data.getUint32(
    HEADER_OFFSET_HASH_LO0,
    /*littleEndian*/
    true
  );
  const lo1 = data.getUint32(
    HEADER_OFFSET_HASH_LO1,
    /*littleEndian*/
    true
  );
  const hi0 = data.getUint32(
    HEADER_OFFSET_HASH_HI0,
    /*littleEndian*/
    true
  );
  const hi1 = data.getUint32(
    HEADER_OFFSET_HASH_HI1,
    /*littleEndian*/
    true
  );
  return hex8(hi1) + hex8(hi0) + hex8(lo1) + hex8(lo0);
}
function readParseOptionsKey(data) {
  return data.getUint32(
    HEADER_OFFSET_PARSE_OPTIONS,
    /*littleEndian*/
    true
  ).toString();
}
function readSourceFileLease(data) {
  const lease = data.getBigUint64(
    HEADER_OFFSET_SOURCE_FILE_LEASE,
    /*littleEndian*/
    true
  );
  if (lease === 0n) {
    throw new Error("Source file response has no lease");
  }
  if (lease > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Source file lease ${lease} exceeds the maximum safe integer`);
  }
  return Number(lease);
}
function readSourceFileNodeId(data) {
  const nodeId = data.getBigUint64(
    HEADER_OFFSET_SOURCE_FILE_ID,
    /*littleEndian*/
    true
  );
  if (nodeId === 0n) {
    throw new Error("Source file response has no node ID");
  }
  return nodeId.toString();
}
function hex8(n) {
  return (n >>> 0).toString(16).padStart(8, "0");
}
var RemoteNodeBase = class {
  parent;
  // RemoteNode at runtime
  view;
  index;
  _byteIndex;
  constructor(view, index, parent, byteIndex) {
    this.view = view;
    this.index = index;
    this.parent = parent;
    this._byteIndex = byteIndex;
  }
  get kind() {
    return this.view.getUint32(
      this._byteIndex + NODE_OFFSET_KIND,
      /*littleEndian*/
      true
    );
  }
  get pos() {
    return this.view.getInt32(
      this._byteIndex + NODE_OFFSET_POS,
      /*littleEndian*/
      true
    );
  }
  get end() {
    return this.view.getInt32(
      this._byteIndex + NODE_OFFSET_END,
      /*littleEndian*/
      true
    );
  }
  get next() {
    return this.view.getUint32(
      this._byteIndex + NODE_OFFSET_NEXT,
      /*littleEndian*/
      true
    );
  }
  get parentIndex() {
    return this.view.getUint32(
      this._byteIndex + NODE_OFFSET_PARENT,
      /*littleEndian*/
      true
    );
  }
  get data() {
    return this.view.getUint32(
      this._byteIndex + NODE_OFFSET_DATA,
      /*littleEndian*/
      true
    );
  }
  get dataType() {
    return this.data & NODE_DATA_TYPE_MASK;
  }
  get childMask() {
    if (this.dataType !== NODE_DATA_TYPE_CHILDREN) {
      return -1;
    }
    return this.data & NODE_CHILD_MASK;
  }
  getFileText(start, end) {
    return this.sourceFile._decoder.decode(new Uint8Array(this.view.buffer, this.view.byteOffset + this.sourceFile._offsetStringTable + start, end - start));
  }
  get sourceFile() {
    throw new Error("sourceFile not available on base");
  }
};

// packages/typescript-hooks/node_modules/typescript/dist/api/node/node.generated.js
var RemoteNodeList = class extends Array {
  // Inherited Array methods like filter/map/slice use ArraySpeciesCreate, which would
  // otherwise call `new RemoteNodeList(length)` and fail. Produce a plain Array instead.
  static get [Symbol.species]() {
    return Array;
  }
  parent;
  transformFlags = 0;
  view;
  index;
  _byteIndex;
  // Cursor memoizing the last resolved (logical index -> node index) so that
  // sequential forward access (index loops and list[i], plus forEach/map/
  // reduce/filter) resumes instead of re-walking from the head, turning an
  // O(n) pass over the whole list from O(n^2) into O(n).
  _cursorIndex = 0;
  _cursorNodeIndex = 0;
  get pos() {
    return this.view.getInt32(this._byteIndex + NODE_OFFSET_POS, true);
  }
  get end() {
    return this.view.getInt32(this._byteIndex + NODE_OFFSET_END, true);
  }
  get next() {
    return this.view.getUint32(this._byteIndex + NODE_OFFSET_NEXT, true);
  }
  get firstNodeIndex() {
    return this.index + 1;
  }
  get data() {
    return this.view.getUint32(this._byteIndex + NODE_OFFSET_DATA, true);
  }
  get hasTrailingComma() {
    return (this.view.getUint32(this._byteIndex + NODE_OFFSET_FLAGS, true) & 1) !== 0;
  }
  sourceFile;
  constructor(view, index, parent, sourceFile, offsetNodes) {
    super(view.getUint32(offsetNodes + index * NODE_LEN + NODE_OFFSET_DATA, true));
    this.view = view;
    this.index = index;
    this.parent = parent;
    this.sourceFile = sourceFile;
    this._byteIndex = offsetNodes + index * NODE_LEN;
    this._cursorNodeIndex = index + 1;
    const length = this.length;
    for (let i = 16; i < length; i++) {
      Object.defineProperty(this, i, {
        get() {
          return this.at(i);
        }
      });
    }
  }
  get 0() {
    return this.at(0);
  }
  get 1() {
    return this.at(1);
  }
  get 2() {
    return this.at(2);
  }
  get 3() {
    return this.at(3);
  }
  get 4() {
    return this.at(4);
  }
  get 5() {
    return this.at(5);
  }
  get 6() {
    return this.at(6);
  }
  get 7() {
    return this.at(7);
  }
  get 8() {
    return this.at(8);
  }
  get 9() {
    return this.at(9);
  }
  get 10() {
    return this.at(10);
  }
  get 11() {
    return this.at(11);
  }
  get 12() {
    return this.at(12);
  }
  get 13() {
    return this.at(13);
  }
  get 14() {
    return this.at(14);
  }
  get 15() {
    return this.at(15);
  }
  *[Symbol.iterator]() {
    if (!this.length)
      return;
    let next = this.index + 1;
    while (next) {
      const child = this.getOrCreateChildAtNodeIndex(next);
      next = child.next;
      yield child;
    }
  }
  forEachNode(visitNode3) {
    if (!this.length)
      return;
    let next = this.index + 1;
    while (next) {
      const child = this.getOrCreateChildAtNodeIndex(next);
      next = child.next;
      const result = visitNode3(child);
      if (result)
        return result;
    }
  }
  at(index) {
    if (!Number.isInteger(index)) {
      return void 0;
    }
    if (index >= this.data || index < 0 && -index > this.data) {
      return void 0;
    }
    if (index < 0) {
      index = this.length + index;
    }
    const offsetNodes = this.sourceFile._offsetNodes;
    let i;
    let next;
    if (index >= this._cursorIndex) {
      i = this._cursorIndex;
      next = this._cursorNodeIndex;
    } else {
      i = 0;
      next = this.index + 1;
    }
    for (; i < index; i++) {
      next = this.view.getUint32(offsetNodes + next * NODE_LEN + NODE_OFFSET_NEXT, true);
    }
    this._cursorIndex = index;
    this._cursorNodeIndex = next;
    return this.getOrCreateChildAtNodeIndex(next);
  }
  getOrCreateChildAtNodeIndex(index) {
    let child = this.sourceFile.nodes[index];
    if (!child) {
      const kind = this.view.getUint32(this.sourceFile._offsetNodes + index * NODE_LEN + NODE_OFFSET_KIND, true);
      if (kind === KIND_NODE_LIST) {
        throw new Error("NodeList cannot directly contain another NodeList");
      }
      const sf = this.sourceFile;
      child = new RemoteNode(this.view, index, this.parent, sf, sf._offsetNodes);
      sf.nodes[index] = child;
      sf._timing?.recordMaterialization();
    }
    return child;
  }
  __print() {
    const result = [];
    result.push(`kind: NodeList`);
    result.push(`index: ${this.index}`);
    result.push(`byteIndex: ${this._byteIndex}`);
    result.push(`length: ${this.length}`);
    return result.join("\n");
  }
};
var RemoteNode = class _RemoteNode extends RemoteNodeBase {
  static NODE_LEN = NODE_LEN;
  get sourceFile() {
    return this._sourceFile;
  }
  _sourceFile;
  get id() {
    return `${this.index}.${this.kind}.${this.sourceFile.path}`;
  }
  constructor(view, index, parent, sourceFile, offsetNodes) {
    super(view, index, parent, offsetNodes + index * NODE_LEN);
    this._sourceFile = sourceFile;
  }
  forEachChild(visitNode3, visitList) {
    switch (this.kind) {
      case SyntaxKind.JSDocParameterTag:
        return forEachChildOfJSDocParameterOrPropertyTag(this, visitNode3, visitList);
      case SyntaxKind.JSDocPropertyTag:
        return forEachChildOfJSDocParameterOrPropertyTag(this, visitNode3, visitList);
    }
    if (this.hasChildren()) {
      let next = this.index + 1;
      do {
        const child = this.getOrCreateChildAtNodeIndex(next);
        if (child instanceof RemoteNodeList) {
          if (visitList) {
            const result = visitList(child);
            if (result) {
              return result;
            }
          } else {
            const result = child.forEachNode(visitNode3);
            if (result) {
              return result;
            }
          }
        } else if (child.kind !== SyntaxKind.JSDoc) {
          const result = visitNode3(child);
          if (result) {
            return result;
          }
        }
        next = child.next;
      } while (next);
    }
  }
  *childrenIter() {
    switch (this.kind) {
      case SyntaxKind.JSDocParameterTag:
        return yield* yieldEachChildOfJSDocParameterOrPropertyTag(this);
      case SyntaxKind.JSDocPropertyTag:
        return yield* yieldEachChildOfJSDocParameterOrPropertyTag(this);
    }
    if (this.hasChildren()) {
      let next = this.index + 1;
      do {
        const child = this.getOrCreateChildAtNodeIndex(next);
        if (child instanceof RemoteNodeList) {
          if (child.length) {
            let listNext = child.firstNodeIndex;
            while (listNext) {
              const node = child.getOrCreateChildAtNodeIndex(listNext);
              listNext = node.next;
              const result = yield node;
              if (result) {
                return result;
              }
            }
          }
        } else if (child.kind !== SyntaxKind.JSDoc) {
          const result = yield child;
          if (result) {
            return result;
          }
        }
        next = child.next;
      } while (next);
    }
  }
  get jsDoc() {
    if (!this.hasChildren()) {
      return void 0;
    }
    let result;
    let next = this.index + 1;
    do {
      const child = this.getOrCreateChildAtNodeIndex(next);
      if (!(child instanceof RemoteNodeList) && isJSDoc(child)) {
        (result ??= []).push(child);
      }
      next = child.next;
    } while (next);
    return result;
  }
  getSourceFile() {
    return this.sourceFile;
  }
  getStart(sourceFile, includeJsDocComment) {
    return getTokenPosOfNode(this, sourceFile ?? this.getSourceFile(), includeJsDocComment);
  }
  getFullStart() {
    return this.pos;
  }
  getEnd() {
    return this.end;
  }
  getWidth(sourceFile) {
    return this.getEnd() - this.getStart(sourceFile);
  }
  getFullWidth() {
    return this.end - this.pos;
  }
  getLeadingTriviaWidth(sourceFile) {
    return this.getStart(sourceFile) - this.pos;
  }
  getFullText(sourceFile) {
    return (sourceFile ?? this.getSourceFile()).text.substring(this.pos, this.end);
  }
  getText(sourceFile) {
    sourceFile ??= this.getSourceFile();
    return sourceFile.text.substring(this.getStart(sourceFile), this.end);
  }
  getChildCount(sourceFile) {
    return this.getChildren(sourceFile).length;
  }
  getChildAt(index, sourceFile) {
    return this.getChildren(sourceFile)[index];
  }
  getChildren(sourceFile) {
    return getChildren(this, sourceFile ?? this.getSourceFile());
  }
  getFirstToken(sourceFile) {
    return getFirstToken(this, sourceFile ?? this.getSourceFile());
  }
  getLastToken(sourceFile) {
    return getLastToken(this, sourceFile ?? this.getSourceFile());
  }
  getString(index) {
    const offsetStringTableOffsets = this.sourceFile._offsetStringTableOffsets;
    const start = this.view.getUint32(offsetStringTableOffsets + index * 4, true);
    const end = this.view.getUint32(offsetStringTableOffsets + (index + 1) * 4, true);
    const offsetStringTable = this.sourceFile._offsetStringTable;
    const text = new Uint8Array(this.view.buffer, this.view.byteOffset + offsetStringTable + start, end - start);
    return this.sourceFile._decoder.decode(text);
  }
  getOrCreateChildAtNodeIndex(index) {
    let child = this.sourceFile.nodes[index];
    if (!child) {
      const sf = this.sourceFile;
      const offsetNodes = sf._offsetNodes;
      const kind = this.view.getUint32(offsetNodes + index * NODE_LEN + NODE_OFFSET_KIND, true);
      child = kind === KIND_NODE_LIST ? new RemoteNodeList(this.view, index, this, sf, offsetNodes) : new _RemoteNode(this.view, index, this, sf, offsetNodes);
      sf.nodes[index] = child;
      sf._timing?.recordMaterialization();
    }
    return child;
  }
  hasChildren() {
    if (this._byteIndex >= this.view.byteLength - NODE_LEN) {
      return false;
    }
    const nextNodeParent = this.view.getUint32(this.sourceFile._offsetNodes + (this.index + 1) * NODE_LEN + NODE_OFFSET_PARENT, true);
    return nextNodeParent === this.index;
  }
  getNamedChild(propertyName) {
    const kind = this.kind;
    const propertyNames = childProperties[kind];
    if (!propertyNames) {
      return void 0;
    }
    const order = propertyNames.indexOf(propertyName);
    if (order === -1) {
      return void 0;
    }
    return this.getChildAtOrder(order);
  }
  getChildAtOrder(order) {
    if (!this.hasChildren())
      return void 0;
    const mask = this.childMask;
    if (!(mask & 1 << order)) {
      return void 0;
    }
    const propertyIndex = order - popcount8[~(mask | 255 << order & 255) & 255];
    let childIndex = this.index + 1;
    for (let i = 0; i < propertyIndex; i++) {
      childIndex = this.view.getUint32(this.sourceFile._offsetNodes + childIndex * NODE_LEN + NODE_OFFSET_NEXT, true);
    }
    return this.getOrCreateChildAtNodeIndex(childIndex);
  }
  __print() {
    const result = [];
    result.push(`index: ${this.index}`);
    result.push(`byteIndex: ${this._byteIndex}`);
    result.push(`kind: ${SyntaxKind[this.kind]}`);
    result.push(`pos: ${this.pos}`);
    result.push(`end: ${this.end}`);
    result.push(`next: ${this.next}`);
    result.push(`parent: ${this.parentIndex}`);
    result.push(`data: ${this.data.toString(2).padStart(32, "0")}`);
    const dataType = this.dataType === NODE_DATA_TYPE_CHILDREN ? "children" : this.dataType === NODE_DATA_TYPE_STRING ? "string" : "extended";
    result.push(`dataType: ${dataType}`);
    if (this.dataType === NODE_DATA_TYPE_CHILDREN) {
      result.push(`childMask: ${this.childMask.toString(2).padStart(8, "0")}`);
      result.push(`childProperties: ${childProperties[this.kind]?.join(", ")}`);
    }
    return result.join("\n");
  }
  __printChildren() {
    const result = [];
    let next = this.index + 1;
    while (next) {
      const child = this.getOrCreateChildAtNodeIndex(next);
      next = child.next;
      result.push(child.__print());
    }
    return result.join("\n\n");
  }
  __printSubtree() {
    const result = [this.__print()];
    this.forEachChild(function visitNode3(node) {
      result.push(node.__print());
      node.forEachChild(visitNode3);
    }, (visitList) => {
      result.push(visitList.__print());
    });
    return result.join("\n\n");
  }
  // ═══ Generated boolean property getters ═══
  get containsOnlyTriviaWhiteSpaces() {
    return (this.data & 1 << 24) !== 0;
  }
  get isArrayType() {
    return (this.data & 1 << 24) !== 0;
  }
  get isBracketed() {
    return (this.data & 1 << 24) !== 0;
  }
  get isExportEquals() {
    return (this.data & 1 << 24) !== 0;
  }
  get isNameFirst() {
    return (this.data & 1 << 25) !== 0;
  }
  get isTypeOf() {
    return (this.data & 1 << 24) !== 0;
  }
  get isTypeOnly() {
    return (this.data & 1 << 24) !== 0;
  }
  get multiLine() {
    return (this.data & 1 << 24) !== 0;
  }
  // ═══ Generated SyntaxKind union property getters ═══
  get keyword() {
    switch (this.kind) {
      case SyntaxKind.ModuleDeclaration:
        return this.data >> 24 & 1 ? SyntaxKind.NamespaceKeyword : SyntaxKind.ModuleKeyword;
    }
  }
  get keywordToken() {
    switch (this.kind) {
      case SyntaxKind.MetaProperty:
        return this.data >> 24 & 1 ? SyntaxKind.NewKeyword : SyntaxKind.ImportKeyword;
    }
  }
  get operator() {
    switch (this.kind) {
      case SyntaxKind.PrefixUnaryExpression: {
        const idx = this.data >> 24 & 7;
        if (idx === 1)
          return SyntaxKind.MinusToken;
        if (idx === 2)
          return SyntaxKind.TildeToken;
        if (idx === 3)
          return SyntaxKind.ExclamationToken;
        if (idx === 4)
          return SyntaxKind.PlusPlusToken;
        if (idx === 5)
          return SyntaxKind.MinusMinusToken;
        return SyntaxKind.PlusToken;
      }
      case SyntaxKind.PostfixUnaryExpression:
        return this.data >> 24 & 1 ? SyntaxKind.MinusMinusToken : SyntaxKind.PlusPlusToken;
      case SyntaxKind.TypeOperator: {
        const idx = this.data >> 24 & 3;
        if (idx === 1)
          return SyntaxKind.ReadonlyKeyword;
        if (idx === 2)
          return SyntaxKind.UniqueKeyword;
        return SyntaxKind.KeyOfKeyword;
      }
    }
  }
  get phaseModifier() {
    switch (this.kind) {
      case SyntaxKind.ImportClause: {
        const idx = this.data >> 24 & 3;
        if (idx === 0)
          return void 0;
        return idx === 1 ? SyntaxKind.TypeKeyword : idx === 2 ? SyntaxKind.DeferKeyword : idx === 3 ? SyntaxKind.SourceKeyword : void 0;
      }
    }
  }
  get token() {
    switch (this.kind) {
      case SyntaxKind.HeritageClause:
        return this.data >> 24 & 1 ? SyntaxKind.ImplementsKeyword : SyntaxKind.ExtendsKeyword;
      case SyntaxKind.ImportAttributes:
        return this.data >> 25 & 1 ? SyntaxKind.AssertKeyword : SyntaxKind.WithKeyword;
    }
  }
  get templateFlags() {
    switch (this.kind) {
      case SyntaxKind.TemplateHead:
      case SyntaxKind.TemplateMiddle:
      case SyntaxKind.TemplateTail:
        const extendedDataOffset = this.sourceFile._offsetExtendedData + (this.data & NODE_EXTENDED_DATA_MASK);
        return this.view.getUint32(extendedDataOffset + 8, true);
    }
  }
  get tokenFlags() {
    switch (this.kind) {
      case SyntaxKind.StringLiteral:
      case SyntaxKind.NumericLiteral:
      case SyntaxKind.BigIntLiteral:
      case SyntaxKind.RegularExpressionLiteral:
        const extendedDataOffset = this.sourceFile._offsetExtendedData + (this.data & NODE_EXTENDED_DATA_MASK);
        return this.view.getUint32(extendedDataOffset + 4, true);
      default:
        return 0;
    }
  }
  // ═══ Generated child property getters ═══
  get argument() {
    return this.getNamedChild("argument");
  }
  get argumentExpression() {
    return this.getNamedChild("argumentExpression");
  }
  get arguments() {
    return this.getNamedChild("arguments");
  }
  get assertsModifier() {
    return this.getNamedChild("assertsModifier");
  }
  get asteriskToken() {
    return this.getNamedChild("asteriskToken");
  }
  get attributes() {
    return this.getNamedChild("attributes");
  }
  get awaitModifier() {
    return this.getNamedChild("awaitModifier");
  }
  get block() {
    return this.getNamedChild("block");
  }
  get body() {
    return this.getNamedChild("body");
  }
  get caseBlock() {
    return this.getNamedChild("caseBlock");
  }
  get catchClause() {
    return this.getNamedChild("catchClause");
  }
  get checkType() {
    return this.getNamedChild("checkType");
  }
  get children() {
    return this.getNamedChild("children");
  }
  get className() {
    return this.getNamedChild("className");
  }
  get clauses() {
    return this.getNamedChild("clauses");
  }
  get closingElement() {
    return this.getNamedChild("closingElement");
  }
  get closingFragment() {
    return this.getNamedChild("closingFragment");
  }
  get colonToken() {
    return this.getNamedChild("colonToken");
  }
  get comment() {
    return this.getNamedChild("comment");
  }
  get condition() {
    return this.getNamedChild("condition");
  }
  get constraint() {
    return this.getNamedChild("constraint");
  }
  get declarationList() {
    return this.getNamedChild("declarationList");
  }
  get declarations() {
    return this.getNamedChild("declarations");
  }
  get defaultType() {
    return this.getNamedChild("defaultType");
  }
  get dotDotDotToken() {
    return this.getNamedChild("dotDotDotToken");
  }
  get elements() {
    return this.getNamedChild("elements");
  }
  get elementType() {
    return this.getNamedChild("elementType");
  }
  get elseStatement() {
    return this.getNamedChild("elseStatement");
  }
  get endOfFileToken() {
    return this.getNamedChild("endOfFileToken");
  }
  get equalsGreaterThanToken() {
    return this.getNamedChild("equalsGreaterThanToken");
  }
  get equalsToken() {
    return this.getNamedChild("equalsToken");
  }
  get exclamationToken() {
    return this.getNamedChild("exclamationToken");
  }
  get exportClause() {
    return this.getNamedChild("exportClause");
  }
  get expression() {
    return this.getNamedChild("expression");
  }
  get exprName() {
    return this.getNamedChild("exprName");
  }
  get extendsType() {
    return this.getNamedChild("extendsType");
  }
  get falseType() {
    return this.getNamedChild("falseType");
  }
  get finallyBlock() {
    return this.getNamedChild("finallyBlock");
  }
  get head() {
    return this.getNamedChild("head");
  }
  get heritageClauses() {
    return this.getNamedChild("heritageClauses");
  }
  get importClause() {
    return this.getNamedChild("importClause");
  }
  get incrementor() {
    return this.getNamedChild("incrementor");
  }
  get indexType() {
    return this.getNamedChild("indexType");
  }
  get initializer() {
    return this.getNamedChild("initializer");
  }
  get jsdocPropertyTags() {
    return this.getNamedChild("jsdocPropertyTags");
  }
  get label() {
    return this.getNamedChild("label");
  }
  get left() {
    return this.getNamedChild("left");
  }
  get literal() {
    return this.getNamedChild("literal");
  }
  get members() {
    return this.getNamedChild("members");
  }
  get modifiers() {
    return this.getNamedChild("modifiers");
  }
  get moduleReference() {
    return this.getNamedChild("moduleReference");
  }
  get moduleSpecifier() {
    return this.getNamedChild("moduleSpecifier");
  }
  get name() {
    return this.getNamedChild("name");
  }
  get namedBindings() {
    return this.getNamedChild("namedBindings");
  }
  get nameExpression() {
    return this.getNamedChild("nameExpression");
  }
  get namespace() {
    return this.getNamedChild("namespace");
  }
  get nameType() {
    return this.getNamedChild("nameType");
  }
  get objectAssignmentInitializer() {
    return this.getNamedChild("objectAssignmentInitializer");
  }
  get objectType() {
    return this.getNamedChild("objectType");
  }
  get openingElement() {
    return this.getNamedChild("openingElement");
  }
  get openingFragment() {
    return this.getNamedChild("openingFragment");
  }
  get operand() {
    return this.getNamedChild("operand");
  }
  get operatorToken() {
    return this.getNamedChild("operatorToken");
  }
  get parameterName() {
    return this.getNamedChild("parameterName");
  }
  get parameters() {
    return this.getNamedChild("parameters");
  }
  get postfixToken() {
    return this.getNamedChild("postfixToken");
  }
  get properties() {
    return this.getNamedChild("properties");
  }
  get propertyName() {
    return this.getNamedChild("propertyName");
  }
  get qualifier() {
    return this.getNamedChild("qualifier");
  }
  get questionDotToken() {
    return this.getNamedChild("questionDotToken");
  }
  get questionToken() {
    return this.getNamedChild("questionToken");
  }
  get readonlyToken() {
    return this.getNamedChild("readonlyToken");
  }
  get right() {
    return this.getNamedChild("right");
  }
  get statement() {
    return this.getNamedChild("statement");
  }
  get statements() {
    return this.getNamedChild("statements");
  }
  get tag() {
    return this.getNamedChild("tag");
  }
  get tagName() {
    return this.getNamedChild("tagName");
  }
  get tags() {
    return this.getNamedChild("tags");
  }
  get template() {
    return this.getNamedChild("template");
  }
  get templateSpans() {
    return this.getNamedChild("templateSpans");
  }
  get thenStatement() {
    return this.getNamedChild("thenStatement");
  }
  get thisArg() {
    return this.getNamedChild("thisArg");
  }
  get trueType() {
    return this.getNamedChild("trueType");
  }
  get tryBlock() {
    return this.getNamedChild("tryBlock");
  }
  get tupleNameSource() {
    return this.getNamedChild("tupleNameSource");
  }
  get type() {
    return this.getNamedChild("type");
  }
  get typeArguments() {
    return this.getNamedChild("typeArguments");
  }
  get typeExpression() {
    return this.getNamedChild("typeExpression");
  }
  get typeName() {
    return this.getNamedChild("typeName");
  }
  get typeParameter() {
    return this.getNamedChild("typeParameter");
  }
  get typeParameters() {
    return this.getNamedChild("typeParameters");
  }
  get types() {
    return this.getNamedChild("types");
  }
  get value() {
    return this.getNamedChild("value");
  }
  get variableDeclaration() {
    return this.getNamedChild("variableDeclaration");
  }
  get whenFalse() {
    return this.getNamedChild("whenFalse");
  }
  get whenTrue() {
    return this.getNamedChild("whenTrue");
  }
  // ═══ Generated string property getters ═══
  get text() {
    switch (this.kind) {
      case SyntaxKind.Identifier:
      case SyntaxKind.PrivateIdentifier:
      case SyntaxKind.JsxText:
      case SyntaxKind.JSDocText:
      case SyntaxKind.JSDocLink:
      case SyntaxKind.JSDocLinkPlain:
      case SyntaxKind.JSDocLinkCode: {
        const stringIndex = this.data & NODE_STRING_INDEX_MASK;
        return this.getString(stringIndex);
      }
      case SyntaxKind.StringLiteral:
      case SyntaxKind.NumericLiteral:
      case SyntaxKind.BigIntLiteral:
      case SyntaxKind.RegularExpressionLiteral:
      case SyntaxKind.NoSubstitutionTemplateLiteral:
      case SyntaxKind.TemplateHead:
      case SyntaxKind.TemplateMiddle:
      case SyntaxKind.TemplateTail:
      case SyntaxKind.SourceFile: {
        const extendedDataOffset = this.sourceFile._offsetExtendedData + (this.data & NODE_EXTENDED_DATA_MASK);
        const stringIndex = this.view.getUint32(extendedDataOffset, true);
        return this.getString(stringIndex);
      }
    }
  }
  get rawText() {
    switch (this.kind) {
      case SyntaxKind.TemplateHead:
      case SyntaxKind.TemplateMiddle:
      case SyntaxKind.TemplateTail:
        const extendedDataOffset = this.sourceFile._offsetExtendedData + (this.data & NODE_EXTENDED_DATA_MASK);
        const stringIndex = this.view.getUint32(extendedDataOffset + 4, true);
        return this.getString(stringIndex);
    }
  }
  // ═══ Generated extended data property getters ═══
  getModifiers() {
    return getModifiers(this);
  }
  // ═══ Other property getters ═══
  get flags() {
    return this.view.getUint32(this._byteIndex + NODE_OFFSET_FLAGS, true);
  }
  get modifierFlags() {
    const mods = this.modifiers;
    if (!mods)
      return ModifierFlags.None;
    let flags = ModifierFlags.None;
    for (const mod of mods) {
      flags |= modifierToFlag(mod.kind);
    }
    return flags;
  }
};

// packages/typescript-hooks/node_modules/typescript/dist/api/node/node.js
var sourceFileExtendedDataOffsets = {
  Text: 0,
  FileName: 4,
  Path: 8,
  LanguageVariant: 12,
  ScriptKind: 16,
  ReferencedFiles: 20,
  TypeReferenceDirectives: 24,
  LibReferenceDirectives: 28,
  Imports: 32,
  ModuleAugmentations: 36,
  AmbientModuleNames: 40,
  ExternalModuleIndicator: 44,
  OriginalText: 48,
  SpanMap: 52,
  SupplementalSourceFileNames: 56,
  CanonicalSourceFileName: 60,
  ContentMapper: 64,
  VirtualFileName: 68,
  DiagnosticDirectives: 72
};
for (const [index, offset] of Object.values(sourceFileExtendedDataOffsets).entries()) {
  if (offset !== index * Uint32Array.BYTES_PER_ELEMENT) {
    throw new Error(`Invalid SourceFile extended data offset ${offset} at index ${index}`);
  }
}
var NO_STRUCTURED_DATA2 = 4294967295;
var RemoteSourceFile = class extends RemoteNode {
  api;
  symbolCache;
  nodes;
  _offsetNodes;
  _offsetStringTableOffsets;
  _offsetStringTable;
  _offsetExtendedData;
  _offsetStructuredData;
  _decoder;
  _timing;
  _lineStarts;
  _cachedText;
  _cachedReferencedFiles;
  _cachedTypeReferenceDirectives;
  _cachedLibReferenceDirectives;
  _cachedImports;
  _cachedModuleAugmentations;
  _cachedAmbientModuleNames;
  _cachedSpanMap;
  _spanMapRead = false;
  _cachedSupplementalSourceFileNames;
  _cachedDiagnosticDirectives;
  _diagnosticDirectivesRead = false;
  _handleFileKey;
  constructor(data, decoder3, timing, api) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const offsetNodes = view.getUint32(
      HEADER_OFFSET_NODES,
      /*littleEndian*/
      true
    );
    super(view, 1, void 0, void 0, offsetNodes);
    this._sourceFile = this;
    this._offsetNodes = offsetNodes;
    this._offsetStringTableOffsets = view.getUint32(
      HEADER_OFFSET_STRING_TABLE_OFFSETS,
      /*littleEndian*/
      true
    );
    this._offsetStringTable = view.getUint32(
      HEADER_OFFSET_STRING_TABLE,
      /*littleEndian*/
      true
    );
    this._offsetExtendedData = view.getUint32(
      HEADER_OFFSET_EXTENDED_DATA,
      /*littleEndian*/
      true
    );
    this._offsetStructuredData = view.getUint32(
      HEADER_OFFSET_STRUCTURED_DATA,
      /*littleEndian*/
      true
    );
    this._decoder = decoder3;
    this._timing = timing;
    this.api = api;
    this.nodes = Array((view.byteLength - offsetNodes) / NODE_LEN);
    this.nodes[1] = this;
    timing?.recordSourceFileFetched(Math.max(0, this.nodes.length - 2));
  }
  /** @internal */
  get contentHash() {
    return readSourceFileHash(this.view);
  }
  /** @internal */
  get parseOptionsKey() {
    return readParseOptionsKey(this.view);
  }
  /** @internal */
  get nodeId() {
    return readSourceFileNodeId(this.view);
  }
  /** @internal */
  get hasServerIdentity() {
    return this.view.getBigUint64(
      HEADER_OFFSET_SOURCE_FILE_ID,
      /*littleEndian*/
      true
    ) !== 0n;
  }
  /**
   * The file component of node handles sent to the server: `#` followed by the
   * server's identity for this exact source file.
   * @internal
   */
  get handleFileKey() {
    if (this._handleFileKey === void 0) {
      const nodeId = this.view.getBigUint64(
        HEADER_OFFSET_SOURCE_FILE_ID,
        /*littleEndian*/
        true
      );
      if (nodeId === 0n) {
        throw new Error("Node has no server source-file identity");
      }
      this._handleFileKey = `#${nodeId}`;
    }
    return this._handleFileKey;
  }
  readFileReferences(structuredDataOffset) {
    if (structuredDataOffset === NO_STRUCTURED_DATA2) {
      return [];
    }
    const buf = new Uint8Array(this.view.buffer, this.view.byteOffset, this.view.byteLength);
    const reader = new MsgpackReader(buf, this._offsetStructuredData + structuredDataOffset);
    const count = reader.readArrayHeader();
    const result = [];
    for (let i = 0; i < count; i++) {
      reader.readArrayHeader();
      const pos = reader.readUint();
      const end = reader.readUint();
      const fileName = reader.readString();
      const resolutionMode = reader.readUint();
      const preserve = reader.readBool();
      result.push({ pos, end, fileName, resolutionMode, preserve });
    }
    return result;
  }
  readNodeIndexArray(structuredDataOffset) {
    if (structuredDataOffset === NO_STRUCTURED_DATA2) {
      return [];
    }
    const buf = new Uint8Array(this.view.buffer, this.view.byteOffset, this.view.byteLength);
    const reader = new MsgpackReader(buf, this._offsetStructuredData + structuredDataOffset);
    const count = reader.readArrayHeader();
    const result = [];
    for (let i = 0; i < count; i++) {
      const nodeIndex = reader.readUint();
      result.push(this.getOrCreateNodeAtIndex(nodeIndex));
    }
    return result;
  }
  readStringArray(structuredDataOffset) {
    if (structuredDataOffset === NO_STRUCTURED_DATA2) {
      return [];
    }
    const buf = new Uint8Array(this.view.buffer, this.view.byteOffset, this.view.byteLength);
    const reader = new MsgpackReader(buf, this._offsetStructuredData + structuredDataOffset);
    const count = reader.readArrayHeader();
    const result = [];
    for (let i = 0; i < count; i++) {
      result.push(reader.readString());
    }
    return result;
  }
  getOrCreateNodeAtIndex(index) {
    let node = this.nodes[index];
    if (!node) {
      let parentIndex = this.view.getUint32(
        this._offsetNodes + index * NODE_LEN + NODE_OFFSET_PARENT,
        /*littleEndian*/
        true
      );
      while (parentIndex !== index && this.view.getUint32(
        this._offsetNodes + parentIndex * NODE_LEN + NODE_OFFSET_KIND,
        /*littleEndian*/
        true
      ) === KIND_NODE_LIST) {
        parentIndex = this.view.getUint32(
          this._offsetNodes + parentIndex * NODE_LEN + NODE_OFFSET_PARENT,
          /*littleEndian*/
          true
        );
      }
      const parent = parentIndex === index ? this : this.getOrCreateNodeAtIndex(parentIndex);
      node = new RemoteNode(this.view, index, parent, this, this._offsetNodes);
      this.nodes[index] = node;
      this._timing?.recordMaterialization();
    }
    return node;
  }
  // ═══ SourceFile-specific extended data getters ═══
  get extendedDataOffset() {
    return this._offsetExtendedData + (this.data & NODE_EXTENDED_DATA_MASK);
  }
  getFileName(stringIndex) {
    return this.getString(stringIndex);
  }
  getPathKey(stringIndex) {
    return this.getString(stringIndex);
  }
  readFileNameArray(structuredDataOffset) {
    return this.readStringArray(structuredDataOffset);
  }
  get fileName() {
    const stringIndex = this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.FileName,
      /*littleEndian*/
      true
    );
    return this.getFileName(stringIndex);
  }
  get path() {
    const stringIndex = this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.Path,
      /*littleEndian*/
      true
    );
    return this.getPathKey(stringIndex);
  }
  get languageVariant() {
    return this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.LanguageVariant,
      /*littleEndian*/
      true
    );
  }
  get scriptKind() {
    return this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.ScriptKind,
      /*littleEndian*/
      true
    );
  }
  get referencedFiles() {
    if (this._cachedReferencedFiles !== void 0)
      return this._cachedReferencedFiles;
    const offset = this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.ReferencedFiles,
      /*littleEndian*/
      true
    );
    const files = this.readFileReferences(offset);
    this._cachedReferencedFiles = files;
    return files;
  }
  get typeReferenceDirectives() {
    if (this._cachedTypeReferenceDirectives !== void 0)
      return this._cachedTypeReferenceDirectives;
    const offset = this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.TypeReferenceDirectives,
      /*littleEndian*/
      true
    );
    const directives = this.readFileReferences(offset);
    this._cachedTypeReferenceDirectives = directives;
    return directives;
  }
  get libReferenceDirectives() {
    if (this._cachedLibReferenceDirectives !== void 0)
      return this._cachedLibReferenceDirectives;
    const offset = this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.LibReferenceDirectives,
      /*littleEndian*/
      true
    );
    const directives = this.readFileReferences(offset);
    this._cachedLibReferenceDirectives = directives;
    return directives;
  }
  get imports() {
    if (this._cachedImports !== void 0)
      return this._cachedImports;
    const offset = this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.Imports,
      /*littleEndian*/
      true
    );
    const imports = this.readNodeIndexArray(offset);
    this._cachedImports = imports;
    return imports;
  }
  get moduleAugmentations() {
    if (this._cachedModuleAugmentations !== void 0)
      return this._cachedModuleAugmentations;
    const offset = this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.ModuleAugmentations,
      /*littleEndian*/
      true
    );
    const moduleAugmentations = this.readNodeIndexArray(offset);
    this._cachedModuleAugmentations = moduleAugmentations;
    return moduleAugmentations;
  }
  get ambientModuleNames() {
    if (this._cachedAmbientModuleNames !== void 0)
      return this._cachedAmbientModuleNames;
    const offset = this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.AmbientModuleNames,
      /*littleEndian*/
      true
    );
    const names = this.readStringArray(offset);
    this._cachedAmbientModuleNames = names;
    return names;
  }
  get externalModuleIndicator() {
    const nodeIndex = this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.ExternalModuleIndicator,
      /*littleEndian*/
      true
    );
    if (nodeIndex === 0)
      return void 0;
    if (nodeIndex === this.index)
      return true;
    return this.getOrCreateNodeAtIndex(nodeIndex);
  }
  get originalText() {
    const stringIndex = this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.OriginalText,
      /*littleEndian*/
      true
    );
    return this.getString(stringIndex);
  }
  get spanMap() {
    if (this._spanMapRead)
      return this._cachedSpanMap;
    this._spanMapRead = true;
    const offset = this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.SpanMap,
      /*littleEndian*/
      true
    );
    if (offset === NO_STRUCTURED_DATA2)
      return void 0;
    const buf = new Uint8Array(this.view.buffer, this.view.byteOffset, this.view.byteLength);
    const reader = new MsgpackReader(buf, this._offsetStructuredData + offset);
    const count = reader.readArrayHeader();
    const segments = Array(count);
    for (let i = 0; i < count; i++) {
      const tupleLength = reader.readArrayHeader();
      if (tupleLength !== 5 && tupleLength !== 6)
        throw new Error("Invalid span map segment");
      const virtualStart = reader.readUint();
      const virtualLength = reader.readUint();
      const originalStart = reader.readUint();
      const originalLength = reader.readUint();
      const kind = reader.readUint();
      const features = tupleLength === 6 ? reader.readUint() : SpanMapFeature.All;
      if (kind !== SpanMapKind.Verbatim && kind !== SpanMapKind.Atom && kind !== SpanMapKind.Alias)
        throw new Error(`Invalid span map kind: ${kind}`);
      segments[i] = {
        virtualStart,
        virtualEnd: virtualStart + virtualLength,
        originalStart,
        originalEnd: originalStart + originalLength,
        kind,
        features
      };
    }
    return this._cachedSpanMap = new SpanMap(segments);
  }
  get supplementalSourceFileNames() {
    if (this._cachedSupplementalSourceFileNames !== void 0)
      return this._cachedSupplementalSourceFileNames;
    const offset = this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.SupplementalSourceFileNames,
      /*littleEndian*/
      true
    );
    if (offset === NO_STRUCTURED_DATA2)
      return void 0;
    return this._cachedSupplementalSourceFileNames = this.readFileNameArray(offset);
  }
  get canonicalSourceFileName() {
    const stringIndex = this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.CanonicalSourceFileName,
      /*littleEndian*/
      true
    );
    return stringIndex === NO_STRUCTURED_DATA2 ? void 0 : this.getFileName(stringIndex);
  }
  get contentMapper() {
    const stringIndex = this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.ContentMapper,
      /*littleEndian*/
      true
    );
    return stringIndex === NO_STRUCTURED_DATA2 ? void 0 : this.getString(stringIndex);
  }
  get virtualFileName() {
    const stringIndex = this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.VirtualFileName,
      /*littleEndian*/
      true
    );
    return stringIndex === NO_STRUCTURED_DATA2 ? void 0 : this.getFileName(stringIndex);
  }
  get diagnosticDirectives() {
    if (this._diagnosticDirectivesRead)
      return this._cachedDiagnosticDirectives;
    this._diagnosticDirectivesRead = true;
    const offset = this.view.getUint32(
      this.extendedDataOffset + sourceFileExtendedDataOffsets.DiagnosticDirectives,
      /*littleEndian*/
      true
    );
    if (offset === NO_STRUCTURED_DATA2)
      return void 0;
    const buf = new Uint8Array(this.view.buffer, this.view.byteOffset, this.view.byteLength);
    const reader = new MsgpackReader(buf, this._offsetStructuredData + offset);
    const count = reader.readArrayHeader();
    const directives = Array(count);
    for (let i = 0; i < count; i++) {
      if (reader.readArrayHeader() !== 6)
        throw new Error("Invalid diagnostic directive");
      const originalStart = reader.readUint();
      const originalLength = reader.readUint();
      const virtualStart = reader.readUint();
      const virtualLength = reader.readUint();
      directives[i] = {
        originalRange: { pos: originalStart, end: originalStart + originalLength },
        virtualRange: { pos: virtualStart, end: virtualStart + virtualLength },
        policy: reader.readUint(),
        unusedCode: reader.readUint()
      };
    }
    return this._cachedDiagnosticDirectives = directives;
  }
  get isDeclarationFile() {
    return (this.flags & NodeFlags.Ambient) !== 0;
  }
  get text() {
    if (this._cachedText !== void 0)
      return this._cachedText;
    const text = super.text;
    this._cachedText = text;
    return text;
  }
  // ═══ Line/character position mapping ═══
  getLineStarts() {
    return this._lineStarts ??= computeLineStarts(this.text ?? "");
  }
  getLineAndCharacterOfPosition(position) {
    const lineStarts = this.getLineStarts();
    const line = computeLineOfPosition(lineStarts, position);
    return { line, character: position - lineStarts[line] };
  }
  getPositionOfLineAndCharacter(line, character) {
    const lineStarts = this.getLineStarts();
    if (line < 0 || line >= lineStarts.length) {
      throw new Error(`Bad line number. Line: ${line}, lineStarts.length: ${lineStarts.length}`);
    }
    return lineStarts[line] + character;
  }
};
function computeLineOfPosition(lineStarts, position) {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const middle = low + (high - low >> 1);
    const value = lineStarts[middle];
    if (value < position) {
      low = middle + 1;
    } else if (value > position) {
      high = middle - 1;
    } else {
      return middle;
    }
  }
  return low - 1;
}
function parseNodeHandleFromCompiler(handle) {
  const firstDot = handle.indexOf(".");
  if (firstDot === -1) {
    throw new Error(`Invalid node handle: ${handle}`);
  }
  const secondDot = handle.indexOf(".", firstDot + 1);
  if (secondDot === -1) {
    throw new Error(`Invalid node handle: ${handle}`);
  }
  const indexText = handle.slice(0, firstDot);
  const kindText = handle.slice(firstDot + 1, secondDot);
  const thirdDot = handle.indexOf(".", secondDot + 1);
  if (thirdDot === -1) {
    throw new Error(`Invalid node handle: ${handle}`);
  }
  const fileKey = handle.slice(secondDot + 1, thirdDot);
  const sourceFileId = fileKey.slice(1);
  const path3 = handle.slice(thirdDot + 1);
  const index = Number(indexText);
  const kind = Number(kindText);
  const key = tryPathKeyFromCanonical(path3);
  if (!Number.isSafeInteger(index) || index < 0 || String(index) !== indexText || !Number.isSafeInteger(kind) || kind < 0 || String(kind) !== kindText || !/^#[1-9]\d*$/.test(fileKey) || BigInt(sourceFileId) > 0xffffffffffffffffn || key === void 0) {
    throw new Error(`Invalid node handle: ${handle}`);
  }
  return {
    index,
    kind,
    sourceFileId,
    path: key
  };
}
function decodeNode(data) {
  const sf = new RemoteSourceFile(data, new Wtf8Decoder());
  return sf;
}
function sourceFileDescriptor(sourceFile) {
  return {
    fileName: sourceFile.fileName,
    path: sourceFile.path,
    contentHash: sourceFile.contentHash,
    parseOptionsKey: sourceFile.parseOptionsKey,
    scriptKind: sourceFile.scriptKind,
    nodeId: sourceFile.nodeId
  };
}
function getRemoteNodeLocation(node) {
  if (!(node instanceof RemoteNode))
    return void 0;
  const sourceFile = node["_sourceFile"];
  if (!(sourceFile instanceof RemoteSourceFile) || !sourceFile.hasServerIdentity)
    return void 0;
  return { sourceFile, index: node["index"] };
}
function getNodeId(node) {
  if (!(node instanceof RemoteNode)) {
    throw new Error("getNodeId requires a RemoteNode");
  }
  const sourceFile = node["_sourceFile"];
  if (sourceFile instanceof RemoteSourceFile) {
    return `${node["index"]}.${node.kind}.${sourceFile.handleFileKey}.${sourceFile.path}`;
  }
  throw new Error("Node has no server source-file identity");
}
function getNodeRequestHandle(node) {
  if (!(node instanceof RemoteNode)) {
    throw new Error("getNodeRequestHandle requires a RemoteNode");
  }
  const sourceFile = node["_sourceFile"];
  if (sourceFile instanceof RemoteSourceFile) {
    return `${node["index"]}.${sourceFile.handleFileKey}`;
  }
  throw new Error("Node has no server source-file identity");
}

// packages/typescript-hooks/node_modules/typescript/dist/api/prepareCompilerOptions.generated.js
function prepareCompilerOptions(options, currentDirectory) {
  const { declarationDir, outDir, project, rootDir, rootDirs, tsBuildInfoFile, typeRoots, baseUrl, outFile, configFilePath, pathsBasePath, generateCpuProfile, generateTrace, pprofDir, ...rest } = options;
  const result = {
    ...rest,
    declarationDir: declarationDir === void 0 ? void 0 : toRootedDirectoryPath(declarationDir, currentDirectory),
    outDir: outDir === void 0 ? void 0 : toRootedDirectoryPath(outDir, currentDirectory),
    project: project === void 0 ? void 0 : toRootedPath(project, currentDirectory),
    rootDir: rootDir === void 0 ? void 0 : toRootedDirectoryPath(rootDir, currentDirectory),
    rootDirs: rootDirs?.map((value) => toRootedDirectoryPath(value, currentDirectory)),
    tsBuildInfoFile: tsBuildInfoFile === void 0 ? void 0 : toRootedFilePath(tsBuildInfoFile, currentDirectory),
    typeRoots: typeRoots?.map((value) => toRootedDirectoryPath(value, currentDirectory)),
    baseUrl: baseUrl === void 0 ? void 0 : toRootedDirectoryPath(baseUrl, currentDirectory),
    outFile: outFile === void 0 ? void 0 : toRootedFilePath(outFile, currentDirectory),
    configFilePath: configFilePath === void 0 ? void 0 : toRootedFilePath(configFilePath, currentDirectory),
    pathsBasePath: pathsBasePath === void 0 ? void 0 : toRootedDirectoryPath(pathsBasePath, currentDirectory),
    generateCpuProfile: generateCpuProfile === void 0 ? void 0 : toRootedFilePath(generateCpuProfile, currentDirectory),
    generateTrace: generateTrace === void 0 ? void 0 : toRootedDirectoryPath(generateTrace, currentDirectory),
    pprofDir: pprofDir === void 0 ? void 0 : toRootedDirectoryPath(pprofDir, currentDirectory)
  };
  return result;
}

// packages/typescript-hooks/node_modules/typescript/dist/api/printer.js
function encodePrintNode(node, emitContext) {
  let emitNodes;
  let originalFiles;
  let originalNodes2;
  const fileIndices = /* @__PURE__ */ new Map();
  const encoded = encodeNode(node, (node2, index) => {
    const original = getOriginalNode(node2);
    const location = original !== node2 ? getRemoteNodeLocation(original) : void 0;
    if (location) {
      let file = fileIndices.get(location.sourceFile);
      if (file === void 0) {
        file = (originalFiles ??= []).push(sourceFileDescriptor(location.sourceFile)) - 1;
        fileIndices.set(location.sourceFile, file);
      }
      (originalNodes2 ??= {})[index] = { file, index: location.index };
    }
    const emitNode = emitContext?.getEmitNode(node2);
    if (emitNode === void 0)
      return;
    (emitNodes ??= {})[index] = {
      emitFlags: emitNode.emitFlags,
      leadingComments: emitNode.leadingComments?.map((c) => ({ ...c })),
      trailingComments: emitNode.trailingComments?.map((c) => ({ ...c }))
    };
  });
  return { data: uint8ArrayToBase64(encoded), emitNodes, originalFiles, originalNodes: originalNodes2 };
}
function createEmitContext() {
  const emitNodes = /* @__PURE__ */ new WeakMap();
  function getOrCreateEmitNode(node) {
    let emitNode = emitNodes.get(node);
    if (!emitNode) {
      emitNode = { emitFlags: 0, leadingComments: void 0, trailingComments: void 0 };
      emitNodes.set(node, emitNode);
    }
    return emitNode;
  }
  return {
    getEmitNode(node) {
      return emitNodes.get(node);
    },
    setEmitFlags(node, emitFlags) {
      getOrCreateEmitNode(node).emitFlags = emitFlags;
      return node;
    },
    getEmitFlags(node) {
      return emitNodes.get(node)?.emitFlags ?? 0;
    },
    addSyntheticLeadingComment(node, kind, text, hasTrailingNewLine, hasLeadingNewLine) {
      (getOrCreateEmitNode(node).leadingComments ??= []).push({ kind, text, hasTrailingNewLine, hasLeadingNewLine });
      return node;
    },
    setSyntheticLeadingComments(node, comments) {
      getOrCreateEmitNode(node).leadingComments = comments;
      return node;
    },
    getSyntheticLeadingComments(node) {
      return emitNodes.get(node)?.leadingComments;
    },
    addSyntheticTrailingComment(node, kind, text, hasTrailingNewLine, hasLeadingNewLine) {
      (getOrCreateEmitNode(node).trailingComments ??= []).push({ kind, text, hasTrailingNewLine, hasLeadingNewLine });
      return node;
    },
    setSyntheticTrailingComments(node, comments) {
      getOrCreateEmitNode(node).trailingComments = comments;
      return node;
    },
    getSyntheticTrailingComments(node) {
      return emitNodes.get(node)?.trailingComments;
    },
    suppressLeadingAndTrailingComments(node) {
      for (let n = node; n; n = n.pos < 0 ? getFirstChild(n) : void 0) {
        getOrCreateEmitNode(n).emitFlags |= EmitFlags.NoLeadingComments;
      }
      for (let n = node; n; n = n.end < 0 ? getLastChild(n) : void 0) {
        getOrCreateEmitNode(n).emitFlags |= EmitFlags.NoTrailingComments;
      }
      return node;
    }
  };
}
function getFirstChild(node) {
  return node.forEachChild((child) => child);
}
function getLastChild(node) {
  let lastChild;
  node.forEachChild((child) => {
    if (nodeIsPresent(child))
      lastChild = child;
  }, (children) => {
    for (let i = children.length - 1; i >= 0; i--) {
      if (nodeIsPresent(children[i])) {
        lastChild = children[i];
        break;
      }
    }
  });
  return lastChild;
}
function nodeIsPresent(node) {
  return node.pos !== node.end || node.pos < 0 || node.kind === SyntaxKind.EndOfFile;
}

// packages/typescript-hooks/node_modules/typescript/enums/moduleDetectionKind.js
var ModuleDetectionKind;
(function(ModuleDetectionKind2) {
  ModuleDetectionKind2[ModuleDetectionKind2["None"] = 0] = "None";
  ModuleDetectionKind2[ModuleDetectionKind2["Auto"] = 1] = "Auto";
  ModuleDetectionKind2[ModuleDetectionKind2["Legacy"] = 2] = "Legacy";
  ModuleDetectionKind2[ModuleDetectionKind2["Force"] = 3] = "Force";
})(ModuleDetectionKind || (ModuleDetectionKind = {}));

// packages/typescript-hooks/node_modules/typescript/dist/api/proto.js
function validateSymbolOwner(owner) {
  switch (owner.kind) {
    case SymbolOwnerKind.File:
      if (!owner.file || owner.snapshot !== void 0 || owner.project !== void 0) {
        throw new Error("Invalid file symbol owner");
      }
      return;
    case SymbolOwnerKind.Snapshot:
      if (owner.file !== void 0 || owner.snapshot === void 0 || owner.project === void 0) {
        throw new Error("Invalid snapshot symbol owner");
      }
      return;
    default:
      throw new Error(`Invalid symbol owner kind '${owner.kind}'`);
  }
}
function validateSymbolResponse(response) {
  validateSymbolOwner(response.reference);
}
function resolveFileName(identifier) {
  if (typeof identifier === "string") {
    return identifier;
  }
  if (typeof identifier !== "object" || identifier == void 0 || typeof identifier.uri !== "string") {
    const received = typeof identifier === "object" && identifier != void 0 ? `an object with keys: ${Object.keys(identifier).join(", ")}` : String(identifier);
    throw new TypeError(`Expected a string or { uri } for the document, received ${received}`);
  }
  return documentURIToFileName(identifier.uri);
}

// packages/typescript-hooks/node_modules/typescript/dist/api/sourceFileCache.js
function snapshotRefKey(snapshotId, projectId) {
  return `snapshot:${snapshotId}:${projectId}`;
}
function leaseRefKey(leaseId) {
  return `lease:${leaseId}`;
}
function descriptorFromFile(file) {
  return {
    fileName: file.fileName,
    path: file.path,
    contentHash: file.contentHash,
    parseOptionsKey: file.parseOptionsKey,
    scriptKind: file.scriptKind,
    nodeId: file.nodeId
  };
}
function descriptorsEqual(left, right) {
  return left.fileName === right.fileName && left.path === right.path && left.contentHash === right.contentHash && left.parseOptionsKey === right.parseOptionsKey && left.scriptKind === right.scriptKind && left.nodeId === right.nodeId;
}
var SourceFileCache = class {
  /** Map from path to all cached versions of that file */
  cache = /* @__PURE__ */ new Map();
  /** Map from snapshotId to (projectId → Set of paths fetched through that project) */
  snapshotProjectPaths = /* @__PURE__ */ new Map();
  /** Map from direct lease ID to its retained path */
  leasePaths = /* @__PURE__ */ new Map();
  /** Map from source-file node ID to its record, for resolving compact symbol references */
  recordsByNodeId = /* @__PURE__ */ new Map();
  /**
   * Get a cached source file already retained for the given (snapshot, project) pair.
   * This does not require a content hash or parse options key — it returns the entry
   * if one exists with a matching ref. Used to skip the server request entirely when
   * retainForSnapshot has already carried over the ref.
   *
   * A given (snapshot, project) pair always parses a file the same way, so there is
   * at most one matching entry per ref.
   */
  getRetained(path3, snapshotId, projectId) {
    const entries = this.cache.get(path3);
    if (!entries)
      return void 0;
    const key = snapshotRefKey(snapshotId, projectId);
    const entry = entries.find((e) => e.refs.has(key));
    return entry?.file;
  }
  get(file) {
    return this.find(file)?.file;
  }
  getOrCreateRecord(file, snapshotId, projectId) {
    let entries = this.cache.get(file.path);
    if (!entries) {
      entries = [];
      this.cache.set(file.path, entries);
    }
    let record = this.findDescriptor(file, entries);
    if (!record) {
      record = this.addRecord(entries, {
        descriptor: file,
        refs: /* @__PURE__ */ new Set(),
        symbolsById: /* @__PURE__ */ new Map(),
        symbolsByDeclarationNodeIndex: /* @__PURE__ */ new Map(),
        declarationSymbolRequests: /* @__PURE__ */ new Map()
      });
    }
    this.retainRecordForSnapshot(record, snapshotId, projectId);
    return record;
  }
  /** Find the live record for a source-file node ID without creating or retaining one. */
  findRecord(nodeId) {
    return this.recordsByNodeId.get(nodeId);
  }
  /** Retain an existing record for a snapshot/project that reused one of its cached objects. */
  retainRecord(record, snapshotId, projectId) {
    if (this.recordsByNodeId.get(record.descriptor.nodeId) !== record) {
      throw new Error(`Source file record '${record.descriptor.fileName}' is no longer cached`);
    }
    this.retainRecordForSnapshot(record, snapshotId, projectId);
  }
  /** Attach a source file fetched by its descriptor to its existing record. */
  attachFile(record, file) {
    if (!descriptorsEqual(descriptorFromFile(file), record.descriptor)) {
      throw new Error(`Source file does not match cached record '${record.descriptor.fileName}'`);
    }
    const result = record.file ??= file;
    result.symbolCache = record;
    return result;
  }
  getOrCreateSymbol(record, file, id, create) {
    if (!descriptorsEqual(file, record.descriptor)) {
      throw new Error(`Symbol ${id} does not belong to '${record.descriptor.fileName}'`);
    }
    let symbol = record.symbolsById.get(id);
    if (!symbol) {
      symbol = create();
      record.symbolsById.set(id, symbol);
    }
    return symbol;
  }
  /**
   * Store a source file in the cache and retain it for the given (snapshot, project) pair.
   * Returns the cached file — which may be an existing entry if the hash matches.
   */
  set(file, snapshotId, projectId) {
    const result = this.setWithRef(file, snapshotRefKey(snapshotId, projectId));
    this.trackPath(snapshotId, projectId, file.path);
    return result;
  }
  /**
   * Store a source file in the cache and retain it for a direct lease.
   * Returns the cached file so leased and program-owned files share identity.
   */
  setForLease(file, leaseId) {
    if (this.leasePaths.has(leaseId)) {
      throw new Error(`Source file lease ${leaseId} is already cached`);
    }
    const result = this.setWithRef(file, leaseRefKey(leaseId));
    this.leasePaths.set(leaseId, file.path);
    return result;
  }
  setWithRef(file, ref) {
    let entries = this.cache.get(file.path);
    if (!entries) {
      entries = [];
      this.cache.set(file.path, entries);
    }
    let record = this.find(file, entries);
    if (!record) {
      record = file.symbolCache ?? {
        descriptor: descriptorFromFile(file),
        refs: /* @__PURE__ */ new Set(),
        symbolsById: /* @__PURE__ */ new Map(),
        symbolsByDeclarationNodeIndex: /* @__PURE__ */ new Map(),
        declarationSymbolRequests: /* @__PURE__ */ new Map()
      };
      this.addRecord(entries, record);
    }
    record.refs.add(ref);
    return this.attachFile(record, file);
  }
  addRecord(entries, record) {
    entries.push(record);
    this.recordsByNodeId.set(record.descriptor.nodeId, record);
    return record;
  }
  retainRecordForSnapshot(record, snapshotId, projectId) {
    record.refs.add(snapshotRefKey(snapshotId, projectId));
    this.trackPath(snapshotId, projectId, record.descriptor.path);
  }
  find(file, entries = this.cache.get(file.path)) {
    return this.findDescriptor(descriptorFromFile(file), entries);
  }
  findDescriptor(file, entries = this.cache.get(file.path)) {
    return entries?.find((entry) => descriptorsEqual(entry.descriptor, file));
  }
  /**
   * Retain cache entries from a previous snapshot for a new snapshot.
   * For each project in the previous snapshot:
   *   - Removed projects: skip (don't retain any refs).
   *   - Changed projects: retain refs for files not listed in changedFiles/deletedFiles.
   *   - Unchanged projects: retain all refs.
   */
  retainForSnapshot(newSnapshotId, previousSnapshotId, changes) {
    const prevProjectMap = this.snapshotProjectPaths.get(previousSnapshotId);
    if (!prevProjectMap)
      return;
    const removedProjects = new Set(changes?.removedProjects ?? []);
    const changedProjects = changes?.changedProjects ?? {};
    for (const [projectId, paths] of prevProjectMap) {
      if (removedProjects.has(projectId))
        continue;
      const projectChanges = changedProjects[projectId];
      let invalidPaths;
      if (projectChanges) {
        invalidPaths = /* @__PURE__ */ new Set();
        for (const p of projectChanges.changedFiles ?? [])
          invalidPaths.add(p);
        for (const p of projectChanges.deletedFiles ?? [])
          invalidPaths.add(p);
      }
      const prevRef = snapshotRefKey(previousSnapshotId, projectId);
      const newRef = snapshotRefKey(newSnapshotId, projectId);
      for (const path3 of paths) {
        if (invalidPaths?.has(path3))
          continue;
        const entries = this.cache.get(path3);
        if (!entries)
          continue;
        for (const entry of entries) {
          if (entry.refs.has(prevRef)) {
            entry.refs.add(newRef);
            this.trackPath(newSnapshotId, projectId, path3);
          }
        }
      }
    }
  }
  /**
   * Release all entries retained by the given snapshot across all projects.
   * Only visits paths that the snapshot actually referenced.
   * Entries with no remaining refs are evicted.
   */
  releaseSnapshot(snapshotId) {
    const projectMap = this.snapshotProjectPaths.get(snapshotId);
    if (!projectMap)
      return;
    for (const [projectId, paths] of projectMap) {
      const key = snapshotRefKey(snapshotId, projectId);
      for (const path3 of paths) {
        this.releaseRef(path3, key);
      }
    }
    this.snapshotProjectPaths.delete(snapshotId);
  }
  releaseLease(leaseId) {
    const path3 = this.leasePaths.get(leaseId);
    if (path3 === void 0)
      return;
    this.releaseRef(path3, leaseRefKey(leaseId));
    this.leasePaths.delete(leaseId);
  }
  releaseRef(path3, ref) {
    const entries = this.cache.get(path3);
    if (!entries)
      return;
    for (let i = entries.length - 1; i >= 0; i--) {
      entries[i].refs.delete(ref);
      if (entries[i].refs.size === 0) {
        const evicted = entries[i];
        entries.splice(i, 1);
        if (this.recordsByNodeId.get(evicted.descriptor.nodeId) === evicted) {
          this.recordsByNodeId.delete(evicted.descriptor.nodeId);
        }
      }
    }
    if (entries.length === 0) {
      this.cache.delete(path3);
    }
  }
  trackPath(snapshotId, projectId, path3) {
    let projectMap = this.snapshotProjectPaths.get(snapshotId);
    if (!projectMap) {
      projectMap = /* @__PURE__ */ new Map();
      this.snapshotProjectPaths.set(snapshotId, projectMap);
    }
    let paths = projectMap.get(projectId);
    if (!paths) {
      paths = /* @__PURE__ */ new Set();
      projectMap.set(projectId, paths);
    }
    paths.add(path3);
  }
  /**
   * Drop local cache ownership without releasing server-side snapshots or leases.
   * Caller-held ASTs may keep detached records alive; newly cached records need not
   * preserve object identity with those detached records.
   */
  clear() {
    for (const record of this.recordsByNodeId.values()) {
      record.refs.clear();
    }
    this.cache.clear();
    this.snapshotProjectPaths.clear();
    this.leasePaths.clear();
    this.recordsByNodeId.clear();
  }
  /**
   * Get the number of unique paths in the cache.
   */
  get size() {
    return this.cache.size;
  }
  /**
   * Check if a path is in the cache.
   */
  has(path3) {
    return this.cache.has(path3);
  }
};

// packages/typescript-hooks/node_modules/typescript/dist/api/fsCallbacks.js
var useOS = /* @__PURE__ */ Symbol("useOS");
var identity = /* @__PURE__ */ Symbol("identity");
var fakeStat = /* @__PURE__ */ Symbol("fakeStat");
var noop = /* @__PURE__ */ Symbol("noop");
var error = /* @__PURE__ */ Symbol("error");
var serverFS = {
  useOS,
  identity,
  fakeStat,
  noop,
  error
};
var fileSystemCallbackTable = {
  readFile: { serverFS: [serverFS.useOS, serverFS.error] },
  fileExists: { serverFS: [serverFS.useOS, serverFS.error] },
  directoryExists: { serverFS: [serverFS.useOS, serverFS.error] },
  getAccessibleEntries: { serverFS: [serverFS.useOS, serverFS.error] },
  realpath: {
    serverFS: [serverFS.useOS, serverFS.identity, serverFS.error]
  },
  stat: {
    serverFS: [serverFS.useOS, serverFS.fakeStat, serverFS.error]
  },
  writeFile: {
    serverFS: [serverFS.useOS, serverFS.noop, serverFS.error]
  },
  removeFile: {
    serverFS: [serverFS.useOS, serverFS.noop, serverFS.error]
  }
};
var fsCallbackNames = Object.keys(fileSystemCallbackTable);
var serverFSSentinelNames = Object.keys(serverFS);
function configureFileSystemCallbacks(fs2) {
  if (!fs2) {
    return { callbackNames: [], arguments: [] };
  }
  const callbackNames = [];
  const args = [];
  for (const name of fsCallbackNames) {
    const value = fs2[name];
    if (typeof value === "function") {
      callbackNames.push(name);
      continue;
    }
    const sentinel = fileSystemCallbackTable[name].serverFS.find((sentinel2) => sentinel2 === value);
    if (sentinel) {
      const sentinelName = getServerFSSentinelName(sentinel);
      if (sentinelName !== "useOS") {
        args.push(`${name}:${sentinelName}`);
      }
      continue;
    }
    throw new TypeError(`Invalid filesystem callback '${name}': expected a function or a supported serverFS sentinel`);
  }
  args.push(...callbackNames);
  return { callbackNames, arguments: args };
}
function encodeFileSystemCallbackResult(name, result) {
  const sentinel = fileSystemCallbackTable[name].serverFS.find((sentinel2) => sentinel2 === result);
  if (sentinel) {
    return { kind: getServerFSSentinelName(sentinel) };
  }
  let valid;
  switch (name) {
    case "directoryExists":
    case "fileExists":
      valid = typeof result === "boolean";
      break;
    case "getAccessibleEntries": {
      const entries = result ?? void 0;
      valid = !!entries && isStringArray(entries.files) && isStringArray(entries.directories) && (entries.symlinks === void 0 || isStringArray(entries.symlinks));
      break;
    }
    case "readFile":
      if (result === void 0)
        return { kind: "missing" };
      valid = typeof result === "string";
      break;
    case "realpath":
      valid = typeof result === "string";
      break;
    case "stat": {
      if (result === void 0)
        return { kind: "missing" };
      const stat = result;
      valid = !!stat && typeof stat.mode === "number" && Number.isSafeInteger(stat.mode) && stat.mode >= 0 && stat.mode <= 4294967295 && typeof stat.size === "number" && Number.isSafeInteger(stat.size) && stat.size >= 0 && stat.mtime instanceof Date && !Number.isNaN(stat.mtime.getTime());
      break;
    }
    case "writeFile":
    case "removeFile":
      valid = result === void 0;
      break;
  }
  if (!valid) {
    throw new TypeError(`Invalid result from filesystem callback '${name}'`);
  }
  return name === "writeFile" || name === "removeFile" ? { kind: "value" } : { kind: "value", value: result };
}
function isStringArray(value) {
  return Array.isArray(value) && value.every((element) => typeof element === "string");
}
function getServerFSSentinelName(sentinel) {
  for (const name of serverFSSentinelNames) {
    if (serverFS[name] === sentinel) {
      return name;
    }
  }
  throw new TypeError("Unknown serverFS sentinel");
}

// packages/typescript-hooks/node_modules/typescript/lib/getExePath.js
function getExePath({ fs: fs2, module, path: path3, url }) {
  const __dirname = path3.dirname(url.fileURLToPath(import.meta.url));
  const normalizedDirname = __dirname.replace(/\\/g, "/");
  const pkg = JSON.parse(fs2.readFileSync(path3.join(__dirname, "..", "package.json"), "utf8"));
  const pkgName = pkg.name;
  const [scope, baseName] = pkgName.startsWith("@") ? pkgName.split("/") : ["@typescript", pkgName];
  const binNames = pkg.bin && typeof pkg.bin === "object" ? Object.keys(pkg.bin) : [];
  if (binNames.length !== 1 || binNames[0] !== "tsc") {
    throw new Error(`Expected ${pkgName} to declare exactly one bin entry named tsc.`);
  }
  let exeDir;
  const expectedPackage = baseName + "-" + process.platform + "-" + process.arch;
  if (normalizedDirname.endsWith("/packages/" + baseName + "/lib")) {
    exeDir = path3.resolve(__dirname, "..", "..", "..", "built", "local");
  } else if (normalizedDirname.endsWith("/built/npm/" + baseName + "/lib")) {
    exeDir = path3.resolve(__dirname, "..", "..", expectedPackage, "lib");
  } else {
    const platformPackageName = scope + "/" + expectedPackage;
    try {
      if (typeof import.meta.resolve === "undefined") {
        const require2 = module.createRequire(import.meta.url);
        const packageJson = require2.resolve(platformPackageName + "/package.json");
        exeDir = path3.join(path3.dirname(packageJson), "lib");
      } else {
        const packageJson = import.meta.resolve(platformPackageName + "/package.json");
        const packageJsonPath = url.fileURLToPath(packageJson);
        exeDir = path3.join(path3.dirname(packageJsonPath), "lib");
      }
    } catch (e) {
      throw new Error("Unable to resolve " + platformPackageName + ". Either your platform is unsupported, or you are missing the package on disk.");
    }
  }
  let exe = path3.join(exeDir, "tsc");
  if (process.platform === "win32") {
    exe += ".exe";
    if (exe.length >= 248) {
      exe = "\\\\?\\" + exe;
    }
  }
  if (!fs2.existsSync(exe)) {
    throw new Error("Executable not found: " + exe);
  }
  return exe;
}

// packages/typescript-hooks/node_modules/typescript/dist/api/nodeProcess.js
function nodeProcess() {
  const process2 = globalThis.process;
  if (typeof process2?.getBuiltinModule !== "function") {
    throw new Error("Starting or connecting to a TypeScript API server requires Node.js 20.16 or later; in other environments, provide a transport.");
  }
  return process2;
}
function getDefaultExePath() {
  const process2 = nodeProcess();
  return getExePath({
    fs: process2.getBuiltinModule("node:fs"),
    module: process2.getBuiltinModule("node:module"),
    path: process2.getBuiltinModule("node:path"),
    url: process2.getBuiltinModule("node:url")
  });
}

// packages/typescript-hooks/node_modules/typescript/dist/api/options.js
function isSpawnOptions(options) {
  return !options.pipe;
}
function isTransportOptions(options) {
  return !!options.transport;
}
function resolveExePath(options) {
  return options.tsserverPath ?? getDefaultExePath();
}
function getAPIProcessArgs(options, async) {
  const args = ["--api"];
  if (async)
    args.push("--async");
  args.push("--cwd", options.cwd ?? nodeProcess().cwd());
  args.push(`--useCaseSensitiveFileNames=${options.useCaseSensitiveFileNames ?? inferUseCaseSensitiveFileNames()}`);
  if (options.runExternalCode)
    args.push("--runExternalCode");
  if (options.collectTiming)
    args.push("--timing");
  return args;
}
function inferUseCaseSensitiveFileNames() {
  const process2 = nodeProcess();
  if (process2.platform === "win32") {
    return false;
  }
  const fileName = process2.getBuiltinModule("node:url").fileURLToPath(import.meta.url);
  return !process2.getBuiltinModule("node:fs").existsSync(fileName.replace(/\w/g, (char) => char === char.toUpperCase() ? char.toLowerCase() : char.toUpperCase()));
}

// packages/typescript-hooks/node_modules/typescript/dist/api/syncChannel.js
var MSG_REQUEST = 1;
var MSG_CALL_RESPONSE = 2;
var MSG_CALL_ERROR = 3;
var MSG_RESPONSE = 4;
var MSG_ERROR = 5;
var MSG_CALL = 6;
var sleepBuf;
function sleep(ms) {
  Atomics.wait(sleepBuf ??= new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
var liveChildren;
function trackChild(process2, child) {
  if (!liveChildren) {
    const children = liveChildren = /* @__PURE__ */ new Set();
    process2.on("exit", () => {
      for (const child2 of children) {
        try {
          child2.kill();
        } catch {
        }
      }
      children.clear();
    });
  }
  liveChildren.add(child);
}
function createPipePath() {
  const process2 = nodeProcess();
  return `\\\\.\\pipe\\typescript-sync-${process2.pid}-${process2.getBuiltinModule("node:crypto").randomBytes(16).toString("hex")}`;
}
var SyncRpcChannel = class {
  child;
  readFd;
  writeFd;
  pipeFd;
  callbacks = /* @__PURE__ */ new Map();
  callbackFailure;
  methodBufCache = /* @__PURE__ */ new Map();
  // When true, the payload byte lengths of each request/response are recorded
  // and exposed via the `last*` fields below. These count only the JSON/binary
  // payload bytes, not the MessagePack tuple framing (message type, method
  // name, and length headers).
  collectTiming;
  // Per-request payload byte measurements for the most recently completed
  // request. Only meaningful when `collectTiming` is true. Callers read these
  // immediately after a request returns (the channel is strictly serial).
  lastBytesSent = 0;
  lastBytesReceived = 0;
  fs = nodeProcess().getBuiltinModule("node:fs");
  // Shared empty buffer – avoids allocating Buffer.alloc(0) on every
  // zero-length bin field.
  emptyBuf = Buffer.alloc(0);
  _msgType = 0;
  _msgName = this.emptyBuf;
  _msgPayload = this.emptyBuf;
  headerBuf = Buffer.allocUnsafe(4);
  // Read-ahead buffer – reduces readSync syscalls by buffering data from the pipe.
  readBuf = Buffer.allocUnsafe(65536);
  readBufPos = 0;
  readBufLen = 0;
  // Write buffer – assembles entire tuples for a single writeSync.
  writeBuf = Buffer.allocUnsafe(65536);
  constructor(exe, args, collectTiming = false) {
    this.collectTiming = collectTiming;
    const process2 = nodeProcess();
    const { spawn } = process2.getBuiltinModule("node:child_process");
    const isWindows = process2.platform === "win32";
    if (isWindows) {
      const pipePath = createPipePath();
      this.child = spawn(exe, [...args, "--pipe", pipePath], {
        stdio: ["ignore", "ignore", "inherit"],
        windowsHide: true
      });
      let fd;
      for (let i = 0; i < 500; i++) {
        try {
          fd = this.fs.openSync(pipePath, "r+");
          break;
        } catch {
          if (this.child.exitCode != void 0) {
            throw new Error(`Child process exited with code ${this.child.exitCode} before pipe was ready`);
          }
          sleep(10);
        }
      }
      if (fd === void 0) {
        this.child.kill();
        throw new Error("SyncRpcChannel: timed out connecting to named pipe");
      }
      this.readFd = fd;
      this.writeFd = fd;
      this.pipeFd = fd;
    } else {
      this.child = spawn(exe, args, {
        stdio: ["pipe", "pipe", "inherit"]
      });
      const stdout = this.child.stdout;
      const stdin = this.child.stdin;
      this.readFd = stdout._handle.fd;
      this.writeFd = stdin._handle.fd;
      if (typeof this.readFd !== "number" || this.readFd < 0 || typeof this.writeFd !== "number" || this.writeFd < 0) {
        stdout.destroy();
        stdin.destroy();
        this.child.kill();
        throw new Error("SyncRpcChannel: could not obtain pipe file descriptors.");
      }
      stdout._handle.setBlocking?.(true);
      stdin._handle.setBlocking?.(true);
      stdout.pause();
      stdout.unref();
      stdin.unref();
    }
    trackChild(process2, this.child);
    this.child.unref();
  }
  // ── Public API ──────────────────────────────────────────────────
  /**
   * Send a request and synchronously wait for the response (string).
   * Handles Call (callback) messages from the child inline.
   */
  requestSync(method, payload) {
    this.ensureOpen();
    const result = this.requestBytesSync(method, payload);
    return result.toString("utf-8");
  }
  /**
   * Send a request and synchronously wait for the response (binary).
   * Handles Call (callback) messages from the child inline.
   */
  requestBinarySync(method, payload) {
    this.ensureOpen();
    return this.requestBytesSync(method, payload);
  }
  /** Register a string→string callback that the child may invoke. */
  registerCallback(name, callback) {
    this.callbacks.set(name, callback);
  }
  unregisterCallback(name) {
    this.callbacks.delete(name);
  }
  /** Kill the child process and release resources. */
  close() {
    try {
      liveChildren?.delete(this.child);
      if (this.pipeFd !== void 0) {
        this.fs.closeSync(this.pipeFd);
        this.pipeFd = void 0;
      }
      this.child.stdout?.destroy();
      this.child.stdin?.destroy();
      this.child.kill();
      this.readFd = -1;
      this.writeFd = -1;
    } catch {
    }
  }
  // ── Core request loop ───────────────────────────────────────────
  ensureOpen() {
    if (this.readFd < 0) {
      throw new Error("SyncRpcChannel is closed");
    }
    if (this.callbackFailure) {
      throw this.callbackFailure.error;
    }
  }
  getMethodBuf(method) {
    let buf = this.methodBufCache.get(method);
    if (buf === void 0) {
      buf = Buffer.from(method, "utf-8");
      this.methodBufCache.set(method, buf);
    }
    return buf;
  }
  requestBytesSync(method, payload) {
    const methodBuf = this.getMethodBuf(method);
    if (this.collectTiming) {
      this.lastBytesSent = typeof payload === "string" ? Buffer.byteLength(payload, "utf-8") : payload.length;
      this.lastBytesReceived = 0;
    }
    this.writeTuple(MSG_REQUEST, methodBuf, payload);
    for (; ; ) {
      this.readTuple();
      switch (this._msgType) {
        case MSG_RESPONSE: {
          if (!methodBuf.equals(this._msgName)) {
            throw new Error(`name mismatch for response: expected \`${method}\`, got \`${this._msgName.toString("utf-8")}\``);
          }
          if (this.collectTiming) {
            this.lastBytesSent = typeof payload === "string" ? Buffer.byteLength(payload, "utf-8") : payload.length;
            this.lastBytesReceived = this._msgPayload.length;
          }
          return this._msgPayload;
        }
        case MSG_ERROR: {
          if (methodBuf.equals(this._msgName)) {
            throw new Error(this._msgPayload.toString("utf-8"));
          }
          throw new Error(`name mismatch for response: expected \`${method}\`, got \`${this._msgName.toString("utf-8")}\``);
        }
        case MSG_CALL: {
          try {
            this.handleCall(this._msgName.toString("utf-8"), this._msgPayload);
          } catch (error2) {
            this.callbackFailure = { error: error2 };
            throw error2;
          }
          break;
        }
        default:
          throw new Error(`Invalid message type from child: ${this._msgType}`);
      }
    }
  }
  // ── Callback handling ───────────────────────────────────────────
  /**
   * Handle an incoming MSG_CALL from the child process.
   *
   * After sending the error response back to the child, this method
   * intentionally re-throws to abort the caller's request loop.
   * A failed callback is treated as unrecoverable to match the
   * behavior of the native libsyncrpc addon.
   */
  handleCall(name, payload) {
    const cb = this.callbacks.get(name);
    if (!cb) {
      const errMsg = `unknown callback: \`${name}\`. Please make sure to register it on the JavaScript side before invoking it.`;
      this.writeTuple(MSG_CALL_ERROR, Buffer.from(name, "utf-8"), Buffer.from(errMsg, "utf-8"));
      throw new Error(`no callback named \`${name}\` found`);
    }
    try {
      const result = cb(name, payload.toString("utf-8"));
      this.writeTuple(MSG_CALL_RESPONSE, Buffer.from(name, "utf-8"), Buffer.from(result, "utf-8"));
    } catch (e) {
      const errMsg = String(e instanceof Error ? e.message : e).trim();
      this.writeTuple(MSG_CALL_ERROR, Buffer.from(name, "utf-8"), Buffer.from(errMsg, "utf-8"));
      throw new Error(`Error calling callback \`${name}\`: ${errMsg}`);
    }
  }
  // ── MessagePack tuple write ─────────────────────────────────────
  /**
   * Write a complete [type, name, payload] tuple in as few writeSync
   * calls as possible.  For messages that fit in the pre-allocated
   * write buffer (64 KB), everything is assembled and sent in a single
   * syscall.  Larger messages use two syscalls: one for the header
   * portion and one for the payload data.
   */
  writeTuple(type, name, payload) {
    const nameLen = name.length;
    const payloadIsString = typeof payload === "string";
    const payloadLen = payloadIsString ? Buffer.byteLength(payload, "utf-8") : payload.length;
    const nameHdrSize = binHeaderSize(nameLen);
    const payloadHdrSize = binHeaderSize(payloadLen);
    const headerSize = 2 + nameHdrSize + nameLen + payloadHdrSize;
    const totalSize = headerSize + payloadLen;
    if (totalSize <= this.writeBuf.length) {
      let off = 0;
      this.writeBuf[off++] = MSGPACK_FIXARRAY3;
      this.writeBuf[off++] = type;
      off = writeBinHeader(this.writeBuf, off, nameLen);
      name.copy(this.writeBuf, off);
      off += nameLen;
      off = writeBinHeader(this.writeBuf, off, payloadLen);
      if (payloadLen > 0) {
        if (payloadIsString) {
          this.writeBuf.write(payload, off, payloadLen, "utf-8");
        } else if (payload instanceof Buffer) {
          payload.copy(this.writeBuf, off);
        } else {
          this.writeBuf.set(payload, off);
        }
      }
      this.writeAllBuf(this.writeBuf, totalSize);
    } else {
      let off = 0;
      this.writeBuf[off++] = MSGPACK_FIXARRAY3;
      this.writeBuf[off++] = type;
      off = writeBinHeader(this.writeBuf, off, nameLen);
      name.copy(this.writeBuf, off);
      off += nameLen;
      off = writeBinHeader(this.writeBuf, off, payloadLen);
      this.writeAllBuf(this.writeBuf, off);
      if (payloadLen > 0) {
        if (payloadIsString) {
          this.writeAllBuf(Buffer.from(payload, "utf-8"));
        } else {
          this.writeAllBuf(payload);
        }
      }
    }
  }
  // ── MessagePack tuple read ──────────────────────────────────────
  /**
   * Read a [type, name, payload] tuple into instance fields
   * (_msgType, _msgName, _msgPayload) to avoid allocating a
   * short-lived 3-element array on every call.
   */
  readTuple() {
    const marker = this.readByte();
    if (marker !== MSGPACK_FIXARRAY3) {
      throw new Error(`Expected fixed 3-element array (0x93), received: 0x${marker.toString(16)}`);
    }
    const tb = this.readByte();
    if (tb <= 127) {
      this._msgType = tb;
    } else if (tb === MSGPACK_UINT8) {
      this._msgType = this.readByte();
    } else {
      throw new Error(`Expected positive fixint or uint8 marker, received: 0x${tb.toString(16)}`);
    }
    this._msgName = this.readBin();
    this._msgPayload = this.readBin();
  }
  /**
   * Read a MessagePack bin field.
   */
  readBin() {
    const marker = this.readByte();
    let size;
    switch (marker) {
      case MSGPACK_BIN8:
        size = this.readByte();
        break;
      case MSGPACK_BIN16:
        this.readExactInto(this.headerBuf, 2);
        size = this.headerBuf[0] << 8 | this.headerBuf[1];
        break;
      case MSGPACK_BIN32:
        this.readExactInto(this.headerBuf, 4);
        size = this.headerBuf.readUInt32BE(0);
        break;
      default:
        throw new Error(`Expected binary data (0xc4-0xc6), received: 0x${marker.toString(16)}`);
    }
    if (size === 0)
      return this.emptyBuf;
    return this.readExact(size);
  }
  // ── Low-level synchronous I/O ───────────────────────────────────
  /** Build an EOF error with the child's exit code/signal if available. */
  eofError() {
    const code = this.child.exitCode;
    const signal = this.child.signalCode;
    const detail = signal ? `killed by signal ${signal}` : code != void 0 ? `exited with code ${code}` : "unknown reason";
    return new Error(`Unexpected EOF while reading from child process (${detail})`);
  }
  /** Read a single byte from the buffered read-ahead. */
  readByte() {
    if (this.readBufPos >= this.readBufLen) {
      this.fillReadBuffer();
    }
    return this.readBuf[this.readBufPos++];
  }
  readExact(length) {
    const buf = Buffer.allocUnsafeSlow(length);
    this.readExactInto(buf, length);
    return buf;
  }
  /**
   * Fill the internal read-ahead buffer from the pipe fd.
   * Retries on EAGAIN for non-blocking mode compatibility.
   */
  fillReadBuffer() {
    this.readBufPos = 0;
    this.readBufLen = 0;
    for (; ; ) {
      try {
        const n = this.fs.readSync(this.readFd, this.readBuf);
        if (n === 0) {
          throw this.eofError();
        }
        this.readBufLen = n;
        return;
      } catch (e) {
        if (e instanceof Error && (e.code === "EAGAIN" || e.code === "EWOULDBLOCK")) {
          sleep(1);
          continue;
        }
        throw e;
      }
    }
  }
  /**
   * Synchronously read exactly `length` bytes into `buffer`.
   * Serves from the internal read-ahead buffer first; for large reads
   * that exceed the buffer size, reads directly from the fd to avoid
   * an extra copy.
   */
  readExactInto(buffer, length) {
    let pos = 0;
    while (pos < length) {
      const avail = this.readBufLen - this.readBufPos;
      if (avail > 0) {
        const toCopy = Math.min(avail, length - pos);
        this.readBuf.copy(buffer, pos, this.readBufPos, this.readBufPos + toCopy);
        this.readBufPos += toCopy;
        pos += toCopy;
      } else if (length - pos >= this.readBuf.length) {
        try {
          const n = this.fs.readSync(this.readFd, buffer, { offset: pos, length: length - pos });
          if (n === 0) {
            throw this.eofError();
          }
          pos += n;
        } catch (e) {
          if (e instanceof Error && (e.code === "EAGAIN" || e.code === "EWOULDBLOCK")) {
            sleep(1);
            continue;
          }
          throw e;
        }
      } else {
        this.fillReadBuffer();
      }
    }
  }
  /**
   * Synchronously write all bytes from `data` (up to `length`).
   * Retries on EAGAIN.
   */
  writeAllBuf(data, length) {
    const total = length ?? data.length;
    let pos = 0;
    while (pos < total) {
      try {
        const n = this.fs.writeSync(this.writeFd, data, pos, total - pos);
        pos += n;
      } catch (e) {
        if (e instanceof Error && (e.code === "EAGAIN" || e.code === "EWOULDBLOCK")) {
          sleep(1);
          continue;
        }
        throw e;
      }
    }
  }
};

// packages/typescript-hooks/node_modules/typescript/dist/api/timing.js
var RECENT_REQUEST_CAPACITY = 5;
function emptyAccumulators() {
  return {
    requestCount: 0,
    roundTripMs: 0,
    bytesSent: 0,
    bytesReceived: 0,
    serverTimeMs: 0,
    transportOverheadMs: 0,
    nodesMaterialized: 0,
    sourceFilesFetched: 0,
    nodesFetched: 0
  };
}
function disabledTimingInfo() {
  return {
    enabled: false,
    totals: emptyAccumulators(),
    recentRequests: []
  };
}
function combineTimingInfo(client, server) {
  if (!client.enabled || !server.enabled) {
    return client;
  }
  const serverTimeMs = server.totals.totalProcessingTimeMs;
  const totals = {
    ...client.totals,
    serverTimeMs,
    transportOverheadMs: Math.max(0, client.totals.roundTripMs - serverTimeMs)
  };
  const recentRequests = client.recentRequests.map((r) => ({ ...r }));
  const serverRecent = server.recentRequests;
  const pairs = Math.min(recentRequests.length, serverRecent.length);
  for (let i = 1; i <= pairs; i++) {
    const c = recentRequests[recentRequests.length - i];
    const s = serverRecent[serverRecent.length - i];
    if (c.method === s.method) {
      c.serverTimeMs = s.processingTimeMs;
      c.transportOverheadMs = Math.max(0, c.roundTripMs - s.processingTimeMs);
    }
  }
  return {
    enabled: true,
    totals,
    recentRequests
  };
}
var TimingCollector = class {
  totals = emptyAccumulators();
  // Ring buffer of the most recent requests. `ring` grows to at most
  // RECENT_REQUEST_CAPACITY; once full, `head` marks the oldest entry.
  ring = [];
  head = 0;
  /** Records a single request's measurements. */
  record(sample) {
    this.totals.requestCount++;
    this.totals.roundTripMs += sample.roundTripMs;
    this.totals.bytesSent += sample.bytesSent;
    this.totals.bytesReceived += sample.bytesReceived;
    const entry = {
      method: sample.method,
      roundTripMs: sample.roundTripMs,
      bytesSent: sample.bytesSent,
      bytesReceived: sample.bytesReceived,
      timestamp: Date.now()
    };
    if (this.ring.length < RECENT_REQUEST_CAPACITY) {
      this.ring.push(entry);
    } else {
      this.ring[this.head] = entry;
      this.head = (this.head + 1) % RECENT_REQUEST_CAPACITY;
    }
  }
  /**
   * Records a single AST node materialization. Called on demand as the consumer
   * walks a binary source-file response's tree, so it is not tied to any one
   * request.
   */
  recordMaterialization() {
    this.totals.nodesMaterialized++;
  }
  /**
   * Records a fetched source file: increments the fetched-file counter and adds
   * the file's materializable node count to the fetched-node total, which serves
   * as the denominator for the share of fetched nodes that end up materialized.
   */
  recordSourceFileFetched(materializableNodeCount) {
    this.totals.sourceFilesFetched++;
    this.totals.nodesFetched += materializableNodeCount;
  }
  /** Returns a snapshot of the collected timing information. */
  getInfo() {
    const recentRequests = [];
    for (let i = 0; i < this.ring.length; i++) {
      recentRequests.push(this.ring[(this.head + i) % this.ring.length]);
    }
    return {
      enabled: true,
      totals: { ...this.totals },
      recentRequests
    };
  }
  /** Clears all accumulated totals and recent-request history. */
  reset() {
    this.totals = emptyAccumulators();
    this.ring = [];
    this.head = 0;
  }
};

// packages/typescript-hooks/node_modules/typescript/dist/api/timingDump.js
var TimingDump = class _TimingDump {
  instanceId = nodeProcess().getBuiltinModule("node:crypto").randomUUID();
  startedAt = (/* @__PURE__ */ new Date()).toISOString();
  directory;
  mode;
  transport;
  static fromEnvironment(mode, transport) {
    const process2 = nodeProcess();
    const directory = process2.env.TS_API_TIMING_DIR;
    return directory ? new _TimingDump(process2.getBuiltinModule("node:path").resolve(directory), mode, transport) : void 0;
  }
  constructor(directory, mode, transport) {
    this.directory = directory;
    this.mode = mode;
    this.transport = transport;
  }
  write(client, server, serverTimingError) {
    const process2 = nodeProcess();
    const { mkdirSync: mkdirSync2, writeFileSync } = process2.getBuiltinModule("node:fs");
    const { join } = process2.getBuiltinModule("node:path");
    const snapshot = {
      schemaVersion: 1,
      instanceId: this.instanceId,
      pid: process2.pid,
      mode: this.mode,
      transport: this.transport,
      startedAt: this.startedAt,
      closedAt: (/* @__PURE__ */ new Date()).toISOString(),
      timing: server ? combineTimingInfo(client, server) : client,
      // eslint-disable-next-line no-restricted-syntax -- Keep the field present in the JSON dump.
      serverTiming: server ?? null,
      serverTimingError
    };
    mkdirSync2(this.directory, { recursive: true });
    writeFileSync(join(this.directory, `timing-${process2.pid}-${this.instanceId}.json`), JSON.stringify(snapshot) + "\n", { flag: "wx" });
  }
};

// packages/typescript-hooks/node_modules/typescript/dist/api/sync/transportClient.js
var TransportClient = class {
  encoder = new TextEncoder();
  timing;
  transport;
  maxResponseBytesPerPage;
  constructor(transport, collectTiming, maxResponseBytesPerPage) {
    this.transport = transport;
    this.maxResponseBytesPerPage = maxResponseBytesPerPage;
    if (collectTiming) {
      this.timing = new TimingCollector();
    }
  }
  apiRequest(method, params) {
    const encodedPayload = JSON.stringify(params);
    const start = performance.now();
    const result = this.transport.requestSync(method, encodedPayload);
    this.recordTiming(method, start);
    if (result.length) {
      return JSON.parse(result);
    }
    return void 0;
  }
  registerCallback(name, callback) {
    const register = this.transport.registerCallback;
    const unregister = this.transport.unregisterCallback;
    if (!register || !unregister) {
      throw new Error("Callbacks are not supported by this transport");
    }
    register.call(this.transport, name, (_, payload) => JSON.stringify(callback(JSON.parse(payload))) ?? "");
    return () => unregister.call(this.transport, name);
  }
  batchRequests(requests) {
    const params = { requests };
    if (this.maxResponseBytesPerPage !== void 0) {
      params.maxResponseBytesPerPage = this.maxResponseBytesPerPage;
    }
    const response = this.apiRequest("batchRequests", params);
    let responses = response.responses;
    let continuationToken = response.continuationToken;
    while (continuationToken) {
      const pageParams = {
        requests: [],
        continuationToken
      };
      if (this.maxResponseBytesPerPage !== void 0) {
        pageParams.maxResponseBytesPerPage = this.maxResponseBytesPerPage;
      }
      const page = this.apiRequest("batchRequests", pageParams);
      if (page.responses.length < 200) {
        responses.push(...page.responses);
      } else {
        responses = responses.concat(page.responses);
      }
      continuationToken = page.continuationToken;
    }
    return { responses };
  }
  echo(payload) {
    return this.transport.requestSync("echo", payload);
  }
  echoBinary(payload) {
    return this.transport.requestBinarySync("echo", payload);
  }
  apiRequestBinary(method, params) {
    const start = performance.now();
    const result = this.transport.requestBinarySync(method, this.encoder.encode(JSON.stringify(params)));
    this.recordTiming(method, start);
    return result.length === 0 ? void 0 : result;
  }
  getTimingCollector() {
    return this.timing;
  }
  getTimingInfo() {
    if (!this.timing) {
      return disabledTimingInfo();
    }
    const local = this.timing.getInfo();
    const result = this.transport.requestSync("getServerTiming", "");
    return combineTimingInfo(local, JSON.parse(result));
  }
  resetTimingInfo() {
    if (!this.timing)
      return;
    this.timing.reset();
    this.transport.requestSync("resetServerTiming", "");
  }
  close() {
    this.transport.close();
  }
  recordTiming(method, start) {
    if (!this.timing)
      return;
    this.timing.record({
      method,
      roundTripMs: performance.now() - start,
      bytesSent: this.transport.lastBytesSent,
      bytesReceived: this.transport.lastBytesReceived
    });
  }
};

// packages/typescript-hooks/node_modules/typescript/dist/api/sync/client.js
var Client = class extends TransportClient {
  channel;
  timingDump;
  closed = false;
  constructor(options) {
    if (isTransportOptions(options)) {
      if (options.fs !== void 0) {
        options.transport.setFileSystem?.(options.fs);
      }
      super(options.transport, options.collectTiming ?? false, options.maxResponseBytesPerPage);
      return;
    }
    if (!isSpawnOptions(options)) {
      throw new Error("Socket connections are not yet supported in the sync client");
    }
    const timingDump = TimingDump.fromEnvironment("sync", "spawn");
    if (timingDump) {
      options = { ...options, collectTiming: true };
    }
    const args = getAPIProcessArgs(
      options,
      /*async*/
      false
    );
    const fsConfiguration = configureFileSystemCallbacks(options.fs);
    if (fsConfiguration.arguments.length > 0) {
      args.push(`--callbacks=${fsConfiguration.arguments.join(",")}`);
    }
    const collectTiming = options.collectTiming ?? false;
    const channel = new SyncRpcChannel(resolveExePath(options), args, collectTiming);
    super(channel, collectTiming, options.maxResponseBytesPerPage);
    this.channel = channel;
    this.timingDump = timingDump;
    if (options.fs) {
      for (const name of fsConfiguration.callbackNames) {
        if (name === "writeFile") {
          const callback2 = options.fs.writeFile;
          if (typeof callback2 !== "function")
            throw new Error("Invalid writeFile callback configuration");
          channel.registerCallback(name, (_, arg) => {
            const { path: path3, data } = JSON.parse(arg);
            return JSON.stringify(encodeFileSystemCallbackResult(name, callback2(path3, data)));
          });
          continue;
        }
        const callback = options.fs[name];
        if (typeof callback !== "function")
          throw new Error(`Invalid ${name} callback configuration`);
        channel.registerCallback(name, (_, arg) => {
          return JSON.stringify(encodeFileSystemCallbackResult(name, callback(JSON.parse(arg))));
        });
      }
    }
  }
  close() {
    if (this.closed)
      return;
    this.closed = true;
    try {
      const timing = this.getTimingCollector();
      if (this.timingDump && timing && this.channel) {
        const local = timing.getInfo();
        let server;
        let serverTimingError;
        try {
          server = JSON.parse(this.channel.requestSync("getServerTiming", ""));
        } catch (error2) {
          serverTimingError = String(error2);
        }
        this.timingDump.write(local, server, serverTimingError);
      }
    } finally {
      super.close();
    }
  }
};

// packages/typescript-hooks/node_modules/typescript/dist/api/sync/api.js
var nextModuleResolutionCallbackId = 0;
function registerModuleResolutionCallback(client, callback, getSnapshot) {
  const name = `resolveModuleName/${++nextModuleResolutionCallbackId}`;
  const dispose = client.registerCallback(name, (params) => {
    const { moduleName, containingDirectory, resolutionMode, snapshot: snapshotId, inProgressSnapshot } = params;
    let snapshot = snapshotId === void 0 ? void 0 : getSnapshot(snapshotId);
    if (snapshotId !== void 0 && snapshot === void 0) {
      throw new Error(`Snapshot ${snapshotId} is inactive`);
    }
    if (inProgressSnapshot !== void 0) {
      snapshot = -inProgressSnapshot;
    }
    return callback(moduleName, containingDirectory, resolutionMode, { snapshot });
  });
  return { name, dispose };
}
var API = class _API {
  /** @internal */
  client;
  /** @internal */
  sourceFileCache;
  toPath;
  decoder = new Wtf8Decoder();
  currentDirectory;
  caseSensitivity;
  initialized = false;
  initializing;
  activeSnapshots = /* @__PURE__ */ new Map();
  activeBuildOrchestrators = /* @__PURE__ */ new Set();
  activeSourceFileLeases = /* @__PURE__ */ new Map();
  printer;
  debug;
  constructor(options = {}) {
    this.client = new Client(options);
    this.sourceFileCache = new SourceFileCache();
    this.printer = Printer.create(this.client);
    this.debug = DebugHandlers.create(this.client, this.ensureInitialized);
  }
  /**
   * Looks up a remote node's binder symbol. Throws for synthesized or configuration ASTs.
   */
  get getSymbol() {
    const owner = this;
    function getSymbol2(node) {
      const file = getRemoteSourceFile(node);
      if (!file)
        throw new Error(`Source file not found for declaration`);
      const record = file.symbolCache;
      if (!record)
        throw new Error(`Cached source file not found for declaration`);
      const index = parseNodeHandleFromCompiler(getNodeId(node)).index;
      if (record.symbolsByDeclarationNodeIndex.has(index))
        return record.symbolsByDeclarationNodeIndex.get(index);
      return owner.fetchDeclarationSymbol(record, index);
    }
    function* gen(node) {
      const file = getRemoteSourceFile(node);
      if (!file)
        throw new Error(`Source file not found for declaration`);
      const record = file.symbolCache;
      if (!record)
        throw new Error(`Cached source file not found for declaration`);
      const index = parseNodeHandleFromCompiler(getNodeId(node)).index;
      if (record.symbolsByDeclarationNodeIndex.has(index))
        return record.symbolsByDeclarationNodeIndex.get(index);
      return yield* owner.fetchDeclarationSymbol.gen(record, index);
    }
    return cacheGeneratorMethod(owner, "getSymbol", getSymbol2, gen);
  }
  get fetchDeclarationSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchDeclarationSymbol", function(record, index) {
      const data = owner.client.apiRequest("getSymbolOfDeclaration", {
        file: record.descriptor,
        index
      });
      if (!data) {
        record.symbolsByDeclarationNodeIndex.set(index, void 0);
        return void 0;
      }
      validateSymbolResponse(data);
      const reference = data.reference;
      if (reference.kind !== SymbolOwnerKind.File) {
        throw new Error(`Symbol ${reference.id} is not file-owned`);
      }
      const fileOwner = { record, api: owner };
      const symbol = owner.sourceFileCache.getOrCreateSymbol(record, reference.file, reference.id, () => Symbol2.create(data, { kind: SymbolOwnerKind.File, owner: fileOwner }));
      record.symbolsByDeclarationNodeIndex.set(index, symbol);
      return symbol;
    }, function* (record, index) {
      const data = yield* apiRequest("getSymbolOfDeclaration", {
        file: record.descriptor,
        index
      });
      if (!data) {
        record.symbolsByDeclarationNodeIndex.set(index, void 0);
        return void 0;
      }
      validateSymbolResponse(data);
      const reference = data.reference;
      if (reference.kind !== SymbolOwnerKind.File) {
        throw new Error(`Symbol ${reference.id} is not file-owned`);
      }
      const fileOwner = { record, api: owner };
      const symbol = owner.sourceFileCache.getOrCreateSymbol(record, reference.file, reference.id, () => Symbol2.create(data, { kind: SymbolOwnerKind.File, owner: fileOwner }));
      record.symbolsByDeclarationNodeIndex.set(index, symbol);
      return symbol;
    });
  }
  /**
   * Create an API instance from an existing LSP connection's API session.
   * Use this when connecting to an API pipe provided by an LSP server via custom/initializeAPISession.
   */
  static get fromLSPConnection() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fromLSPConnection", function(options) {
      const api = new _API(options);
      api.ensureInitialized();
      return api;
    }, function* (options) {
      const api = new _API(options);
      yield* api.ensureInitialized.gen();
      return api;
    });
  }
  batch(...requestGenerators) {
    return executeRequestGenerators(requestGenerators, (requests) => this.client.batchRequests(requests).responses);
  }
  get ensureInitialized() {
    const owner = this;
    return cacheGeneratorMethod(owner, "ensureInitialized", function() {
      if (owner.initialized)
        return;
      return owner.initializing ??= owner.initializeWorker();
    }, function* () {
      if (owner.initialized)
        return;
      return owner.initializing ??= yield* owner.initializeWorker.gen();
    });
  }
  get initializeWorker() {
    const owner = this;
    return cacheGeneratorMethod(owner, "initializeWorker", function() {
      try {
        const response = owner.client.apiRequest(
          "initialize",
          /*params*/
          null
        );
        owner.currentDirectory = response.currentDirectory;
        owner.caseSensitivity = response.caseSensitivity;
        owner.toPath = (fileName, basePath = response.currentDirectory) => pathKey(toRootedPath(fileName, toRootedDirectoryPath(basePath, response.currentDirectory)), response.caseSensitivity);
        owner.initialized = true;
      } catch (error2) {
        owner.initializing = void 0;
        throw error2;
      }
    }, function* () {
      try {
        const response = yield* apiRequest("initialize", null);
        owner.currentDirectory = response.currentDirectory;
        owner.caseSensitivity = response.caseSensitivity;
        owner.toPath = (fileName, basePath = response.currentDirectory) => pathKey(toRootedPath(fileName, toRootedDirectoryPath(basePath, response.currentDirectory)), response.caseSensitivity);
        owner.initialized = true;
      } catch (error2) {
        owner.initializing = void 0;
        throw error2;
      }
    });
  }
  getCurrentDirectory() {
    if (this.currentDirectory === void 0) {
      throw new Error("API has not been initialized");
    }
    return this.currentDirectory;
  }
  getCanonicalFileName(fileName) {
    return canonicalize(fileName, this.getCaseSensitivity());
  }
  getCaseSensitivity() {
    if (this.caseSensitivity === void 0) {
      throw new Error("API has not been initialized");
    }
    return this.caseSensitivity;
  }
  getNewLine() {
    return "\n";
  }
  /** @internal */
  get createBuildOrchestrator() {
    const owner = this;
    return cacheGeneratorMethod(owner, "createBuildOrchestrator", function(rootNames, buildOrchestratorOptions) {
      owner.ensureInitialized();
      const orchestratorResponse = owner.client.apiRequest("createBuildOrchestrator", {
        ...buildOrchestratorOptions,
        ...buildOrchestratorOptions.overrideCompilerOptions,
        cwd: buildOrchestratorOptions.cwd === void 0 ? void 0 : toRootedDirectoryPath(buildOrchestratorOptions.cwd, owner.getCurrentDirectory()),
        rootNames
      });
      const orchestrator = BuildOrchestrator.create(owner.client, orchestratorResponse, () => {
        owner.activeBuildOrchestrators.delete(orchestrator);
      });
      owner.activeBuildOrchestrators.add(orchestrator);
      return orchestrator;
    }, function* (rootNames, buildOrchestratorOptions) {
      yield* owner.ensureInitialized.gen();
      const orchestratorResponse = yield* apiRequest("createBuildOrchestrator", {
        ...buildOrchestratorOptions,
        ...buildOrchestratorOptions.overrideCompilerOptions,
        cwd: buildOrchestratorOptions.cwd === void 0 ? void 0 : toRootedDirectoryPath(buildOrchestratorOptions.cwd, owner.getCurrentDirectory()),
        rootNames
      });
      const orchestrator = BuildOrchestrator.create(owner.client, orchestratorResponse, () => {
        owner.activeBuildOrchestrators.delete(orchestrator);
      });
      owner.activeBuildOrchestrators.add(orchestrator);
      return orchestrator;
    });
  }
  /** Gets the compiler's default formatting settings, independent of snapshot preferences. */
  get getDefaultFormatCodeSettings() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getDefaultFormatCodeSettings", function() {
      owner.ensureInitialized();
      return owner.client.apiRequest(
        "getDefaultFormatCodeSettings",
        /*params*/
        null
      );
    }, function* () {
      yield* owner.ensureInitialized.gen();
      return yield* apiRequest("getDefaultFormatCodeSettings", null);
    });
  }
  /** Returns configured type roots or ancestor node_modules/@types candidates, without checking directory existence. */
  get getEffectiveTypeRoots() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getEffectiveTypeRoots", function(compilerOptions) {
      owner.ensureInitialized();
      return owner.client.apiRequest("getEffectiveTypeRoots", {
        compilerOptions: prepareCompilerOptions(compilerOptions, owner.getCurrentDirectory())
      });
    }, function* (compilerOptions) {
      yield* owner.ensureInitialized.gen();
      return yield* apiRequest("getEffectiveTypeRoots", {
        compilerOptions: prepareCompilerOptions(compilerOptions, owner.getCurrentDirectory())
      });
    });
  }
  /** Returns the native build-info output path, or undefined when the options do not produce one. */
  get getTsBuildInfoEmitOutputFilePath() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTsBuildInfoEmitOutputFilePath", function(compilerOptions) {
      owner.ensureInitialized();
      return owner.client.apiRequest("getTsBuildInfoEmitOutputFilePath", {
        compilerOptions: prepareCompilerOptions(compilerOptions, owner.getCurrentDirectory())
      }) ?? void 0;
    }, function* (compilerOptions) {
      yield* owner.ensureInitialized.gen();
      return (yield* apiRequest("getTsBuildInfoEmitOutputFilePath", {
        compilerOptions: prepareCompilerOptions(compilerOptions, owner.getCurrentDirectory())
      })) ?? void 0;
    });
  }
  get parseConfigFile() {
    const owner = this;
    return cacheGeneratorMethod(owner, "parseConfigFile", function(file) {
      owner.ensureInitialized();
      return owner.client.apiRequest("parseConfigFile", { file });
    }, function* (file) {
      yield* owner.ensureInitialized.gen();
      return yield* apiRequest("parseConfigFile", { file });
    });
  }
  get parseCommandLine() {
    const owner = this;
    return cacheGeneratorMethod(owner, "parseCommandLine", function(commandLine) {
      owner.ensureInitialized();
      return owner.client.apiRequest("parseCommandLine", { commandLine });
    }, function* (commandLine) {
      yield* owner.ensureInitialized.gen();
      return yield* apiRequest("parseCommandLine", { commandLine });
    });
  }
  get readConfigFile() {
    const owner = this;
    return cacheGeneratorMethod(owner, "readConfigFile", function(file) {
      owner.ensureInitialized();
      return owner.client.apiRequest("readConfigFile", { file });
    }, function* (file) {
      yield* owner.ensureInitialized.gen();
      return yield* apiRequest("readConfigFile", { file });
    });
  }
  get parseConfigFileTextToJson() {
    const owner = this;
    return cacheGeneratorMethod(owner, "parseConfigFileTextToJson", function(fileName, jsonText) {
      owner.ensureInitialized();
      return owner.client.apiRequest("parseConfigFileTextToJson", { fileName, jsonText });
    }, function* (fileName, jsonText) {
      yield* owner.ensureInitialized.gen();
      return yield* apiRequest("parseConfigFileTextToJson", { fileName, jsonText });
    });
  }
  get parseJsonConfigFileContent() {
    const owner = this;
    return cacheGeneratorMethod(owner, "parseJsonConfigFileContent", function(json, options) {
      owner.ensureInitialized();
      return owner.client.apiRequest("parseJsonConfigFileContent", { json, ...options });
    }, function* (json, options) {
      yield* owner.ensureInitialized.gen();
      return yield* apiRequest("parseJsonConfigFileContent", { json, ...options });
    });
  }
  /**
   * Create and retain a source file independently of a program.
   * Dispose the returned lease when the source file no longer needs to remain available remotely.
   */
  get createSourceFile() {
    const owner = this;
    return cacheGeneratorMethod(owner, "createSourceFile", function(fileName, sourceText, options = {}) {
      owner.ensureInitialized();
      const data = owner.client.apiRequestBinary("createSourceFile", { fileName, sourceText, options });
      if (!data) {
        throw new Error("createSourceFile returned no source file");
      }
      return owner.retainSourceFileResponse(data);
    }, function* (fileName, sourceText, options = {}) {
      yield* owner.ensureInitialized.gen();
      const data = sourceFileResponseToUint8Array(yield* apiRequest("createSourceFile", { fileName, sourceText, options }));
      if (!data) {
        throw new Error("createSourceFile returned no source file");
      }
      return owner.retainSourceFileResponse(data);
    });
  }
  /**
   * Read, create, and retain a source file independently of a program.
   * Dispose the returned lease when the source file no longer needs to remain available remotely.
   */
  get createSourceFileFromFile() {
    const owner = this;
    return cacheGeneratorMethod(owner, "createSourceFileFromFile", function(file, options = {}) {
      owner.ensureInitialized();
      const data = owner.client.apiRequestBinary("createSourceFileFromFile", { fileName: resolveFileName(file), options });
      if (!data) {
        throw new Error("createSourceFileFromFile returned no source file");
      }
      return owner.retainSourceFileResponse(data);
    }, function* (file, options = {}) {
      yield* owner.ensureInitialized.gen();
      const data = sourceFileResponseToUint8Array(yield* apiRequest("createSourceFileFromFile", { fileName: resolveFileName(file), options }));
      if (!data) {
        throw new Error("createSourceFileFromFile returned no source file");
      }
      return owner.retainSourceFileResponse(data);
    });
  }
  /**
   * Retain an ordinary remote source file independently of the snapshot or lease that produced it.
   */
  get retainSourceFile() {
    const owner = this;
    return cacheGeneratorMethod(owner, "retainSourceFile", function(sourceFile) {
      owner.ensureInitialized();
      if (!(sourceFile instanceof RemoteSourceFile)) {
        throw new TypeError("Only remote source files can be retained");
      }
      const cached = owner.sourceFileCache.get(sourceFile);
      if (cached && cached !== sourceFile) {
        throw new Error("Source file is no longer the canonical cached instance");
      }
      const result = owner.client.apiRequest("retainSourceFile", { file: sourceFileDescriptor(sourceFile) });
      return owner.addSourceFileLease(sourceFile, result.lease);
    }, function* (sourceFile) {
      yield* owner.ensureInitialized.gen();
      if (!(sourceFile instanceof RemoteSourceFile)) {
        throw new TypeError("Only remote source files can be retained");
      }
      const cached = owner.sourceFileCache.get(sourceFile);
      if (cached && cached !== sourceFile) {
        throw new Error("Source file is no longer the canonical cached instance");
      }
      const result = yield* apiRequest("retainSourceFile", { file: sourceFileDescriptor(sourceFile) });
      return owner.addSourceFileLease(sourceFile, result.lease);
    });
  }
  retainSourceFileResponse(data) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const lease = readSourceFileLease(view);
    try {
      const decoded = new RemoteSourceFile(data, this.decoder, this.client.getTimingCollector(), this);
      return this.addSourceFileLease(decoded, lease);
    } catch (error2) {
      try {
        this.client.apiRequest("releaseSourceFile", { lease });
      } catch {
      }
      throw error2;
    }
  }
  addSourceFileLease(sourceFile, lease) {
    const cached = this.sourceFileCache.setForLease(sourceFile, lease);
    const retained = RetainedSourceFile.create(cached, lease, () => {
      this.activeSourceFileLeases.delete(lease);
      this.sourceFileCache.releaseLease(lease);
    });
    this.activeSourceFileLeases.set(lease, retained);
    return retained;
  }
  get transpileModule() {
    const owner = this;
    return cacheGeneratorMethod(owner, "transpileModule", function(input, options = {}) {
      owner.ensureInitialized();
      return owner.client.apiRequest("transpileModule", { input, options });
    }, function* (input, options = {}) {
      yield* owner.ensureInitialized.gen();
      return yield* apiRequest("transpileModule", { input, options });
    });
  }
  get transpileModuleFromFile() {
    const owner = this;
    return cacheGeneratorMethod(owner, "transpileModuleFromFile", function(file, options = {}) {
      owner.ensureInitialized();
      return owner.client.apiRequest("transpileModuleFromFile", { fileName: resolveFileName(file), options });
    }, function* (file, options = {}) {
      yield* owner.ensureInitialized.gen();
      return yield* apiRequest("transpileModuleFromFile", { fileName: resolveFileName(file), options });
    });
  }
  get transpileDeclaration() {
    const owner = this;
    return cacheGeneratorMethod(owner, "transpileDeclaration", function(input, options = {}) {
      owner.ensureInitialized();
      return owner.client.apiRequest("transpileDeclaration", { input, options });
    }, function* (input, options = {}) {
      yield* owner.ensureInitialized.gen();
      return yield* apiRequest("transpileDeclaration", { input, options });
    });
  }
  get transpileDeclarationFromFile() {
    const owner = this;
    return cacheGeneratorMethod(owner, "transpileDeclarationFromFile", function(file, options = {}) {
      owner.ensureInitialized();
      return owner.client.apiRequest("transpileDeclarationFromFile", { fileName: resolveFileName(file), options });
    }, function* (file, options = {}) {
      yield* owner.ensureInitialized.gen();
      return yield* apiRequest("transpileDeclarationFromFile", { fileName: resolveFileName(file), options });
    });
  }
  get createSnapshot() {
    const owner = this;
    function createSnapshot(params) {
      owner.ensureInitialized();
      const requestParams = owner.prepareCreateSnapshotParams(params);
      const data = owner.client.apiRequest("createSnapshot", requestParams);
      const snapshot = Snapshot.create(
        data,
        owner.toPath,
        owner,
        () => {
          owner.activeSnapshots.delete(snapshot.id);
          owner.sourceFileCache.releaseSnapshot(snapshot.id);
        },
        owner.createSnapshotUpdater(() => snapshot),
        /*baseSnapshot*/
        void 0
      );
      owner.activeSnapshots.set(snapshot.id, snapshot);
      return snapshot;
    }
    function* gen(params) {
      yield* owner.ensureInitialized.gen();
      const requestParams = owner.prepareCreateSnapshotParams(params);
      const data = yield* apiRequest("createSnapshot", requestParams);
      const snapshot = Snapshot.create(
        data,
        owner.toPath,
        owner,
        () => {
          owner.activeSnapshots.delete(snapshot.id);
          owner.sourceFileCache.releaseSnapshot(snapshot.id);
        },
        owner.createSnapshotUpdater(() => snapshot),
        /*baseSnapshot*/
        void 0
      );
      owner.activeSnapshots.set(snapshot.id, snapshot);
      return snapshot;
    }
    return cacheGeneratorMethod(owner, "createSnapshot", createSnapshot, gen);
  }
  get updateSnapshot() {
    const owner = this;
    return cacheGeneratorMethod(owner, "updateSnapshot", function(baseSnapshot, params) {
      owner.ensureInitialized();
      if (owner.activeSnapshots.get(baseSnapshot.id) !== baseSnapshot || baseSnapshot.isDisposed()) {
        throw new Error("Cannot update an inactive snapshot");
      }
      const data = owner.client.apiRequest("updateSnapshot", {
        snapshot: baseSnapshot.id,
        changes: owner.prepareCreateSnapshotParams(params)
      });
      if (data.snapshot === baseSnapshot.id) {
        owner.client.apiRequest("release", { snapshot: data.snapshot });
        return baseSnapshot;
      }
      owner.sourceFileCache.retainForSnapshot(data.snapshot, baseSnapshot.id, data.changes);
      const snapshot = Snapshot.create(data, owner.toPath, owner, () => {
        owner.activeSnapshots.delete(snapshot.id);
        owner.sourceFileCache.releaseSnapshot(snapshot.id);
      }, owner.createSnapshotUpdater(() => snapshot), baseSnapshot);
      owner.activeSnapshots.set(snapshot.id, snapshot);
      return snapshot;
    }, function* (baseSnapshot, params) {
      yield* owner.ensureInitialized.gen();
      if (owner.activeSnapshots.get(baseSnapshot.id) !== baseSnapshot || baseSnapshot.isDisposed()) {
        throw new Error("Cannot update an inactive snapshot");
      }
      const data = yield* apiRequest("updateSnapshot", {
        snapshot: baseSnapshot.id,
        changes: owner.prepareCreateSnapshotParams(params)
      });
      if (data.snapshot === baseSnapshot.id) {
        yield* apiRequest("release", { snapshot: data.snapshot });
        return baseSnapshot;
      }
      owner.sourceFileCache.retainForSnapshot(data.snapshot, baseSnapshot.id, data.changes);
      const snapshot = Snapshot.create(data, owner.toPath, owner, () => {
        owner.activeSnapshots.delete(snapshot.id);
        owner.sourceFileCache.releaseSnapshot(snapshot.id);
      }, owner.createSnapshotUpdater(() => snapshot), baseSnapshot);
      owner.activeSnapshots.set(snapshot.id, snapshot);
      return snapshot;
    });
  }
  prepareCreateSnapshotParams(params) {
    params ??= {};
    if (params.fileSystem?.kind === "snapshot") {
      const sourceId = params.fileSystem.snapshot;
      const source = sourceId === void 0 ? void 0 : this.activeSnapshots.get(sourceId);
      if (!source || source.isDisposed()) {
        throw new Error("Cannot use an inactive snapshot filesystem");
      }
    }
    const prepareOptions = (options) => {
      if (!options)
        return void 0;
      const { moduleResolver, projectReferences, ...rest } = options;
      moduleResolver?.ensureNotDisposed();
      return {
        ...rest,
        moduleResolver: moduleResolver?.id,
        projectReferences: projectReferences?.map((reference) => ({
          ...reference,
          path: toRootedPath(reference.path, this.getCurrentDirectory())
        }))
      };
    };
    return {
      ...params,
      createPrograms: params.createPrograms?.map((program) => ({ ...program, options: prepareOptions(program.options) })),
      reconfigurePrograms: params.reconfigurePrograms?.map((program) => ({ ...program, options: prepareOptions(program.options) }))
    };
  }
  prepareLanguageServerSnapshotChanges(changes) {
    if (!changes)
      return void 0;
    const prepared = this.prepareCreateSnapshotParams(changes);
    return prepared;
  }
  createSnapshotUpdater(getSnapshot) {
    const update2 = ((params) => this.updateSnapshot(getSnapshot(), params));
    const owner = this;
    update2.gen = function* (params) {
      return yield* owner.updateSnapshot.gen(getSnapshot(), params);
    };
    return update2;
  }
  /**
   * Returns the language server's current canonical snapshot after atomically
   * adopting any supplied API-driven changes. Only available on LSP-connected APIs.
   */
  get getCurrentLanguageServerSnapshot() {
    const owner = this;
    function getCurrentLanguageServerSnapshot(...args) {
      owner.ensureInitialized();
      const changes = args[0];
      const baseSnapshot = args[1];
      if (baseSnapshot && (owner.activeSnapshots.get(baseSnapshot.id) !== baseSnapshot || baseSnapshot.isDisposed())) {
        throw new Error("Cannot use an inactive snapshot as a response base");
      }
      const data = owner.client.apiRequest("getCurrentLanguageServerSnapshot", {
        baseSnapshot: baseSnapshot?.id,
        changes: owner.prepareLanguageServerSnapshotChanges(changes)
      });
      if (baseSnapshot) {
        owner.sourceFileCache.retainForSnapshot(data.snapshot, baseSnapshot.id, data.changes);
      }
      const snapshot = Snapshot.create(data, owner.toPath, owner, () => {
        owner.activeSnapshots.delete(snapshot.id);
        owner.sourceFileCache.releaseSnapshot(snapshot.id);
      }, owner.createSnapshotUpdater(() => snapshot), baseSnapshot);
      owner.activeSnapshots.set(snapshot.id, snapshot);
      return snapshot;
    }
    function* gen(...args) {
      yield* owner.ensureInitialized.gen();
      const changes = args[0];
      const baseSnapshot = args[1];
      if (baseSnapshot && (owner.activeSnapshots.get(baseSnapshot.id) !== baseSnapshot || baseSnapshot.isDisposed())) {
        throw new Error("Cannot use an inactive snapshot as a response base");
      }
      const data = yield* apiRequest("getCurrentLanguageServerSnapshot", {
        baseSnapshot: baseSnapshot?.id,
        changes: owner.prepareLanguageServerSnapshotChanges(changes)
      });
      if (baseSnapshot) {
        owner.sourceFileCache.retainForSnapshot(data.snapshot, baseSnapshot.id, data.changes);
      }
      const snapshot = Snapshot.create(data, owner.toPath, owner, () => {
        owner.activeSnapshots.delete(snapshot.id);
        owner.sourceFileCache.releaseSnapshot(snapshot.id);
      }, owner.createSnapshotUpdater(() => snapshot), baseSnapshot);
      owner.activeSnapshots.set(snapshot.id, snapshot);
      return snapshot;
    }
    return cacheGeneratorMethod(owner, "getCurrentLanguageServerSnapshot", getCurrentLanguageServerSnapshot, gen);
  }
  [globalThis.Symbol.dispose]() {
    this.close();
  }
  get close() {
    const owner = this;
    return cacheGeneratorMethod(owner, "close", function() {
      try {
        for (const retained of [...owner.activeSourceFileLeases.values()]) {
          retained.dispose();
        }
      } finally {
        try {
          for (const orchestrator of [...owner.activeBuildOrchestrators]) {
            orchestrator.dispose();
          }
          for (const snapshot of [...owner.activeSnapshots.values()]) {
            snapshot.dispose();
          }
          owner.sourceFileCache.clear();
        } finally {
          owner.client.close();
        }
      }
    }, function* () {
      try {
        for (const retained of [...owner.activeSourceFileLeases.values()]) {
          yield* retained.dispose.gen();
        }
      } finally {
        try {
          for (const orchestrator of [...owner.activeBuildOrchestrators]) {
            yield* orchestrator.dispose.gen();
          }
          for (const snapshot of [...owner.activeSnapshots.values()]) {
            yield* snapshot.dispose.gen();
          }
          owner.sourceFileCache.clear();
        } finally {
          owner.client.close();
        }
      }
    });
  }
  get createModuleResolver() {
    const owner = this;
    return cacheGeneratorMethod(owner, "createModuleResolver", function(compilerOptions, options) {
      owner.ensureInitialized();
      const callback = options?.resolveModuleName ? registerModuleResolutionCallback(owner.client, options.resolveModuleName, (id) => owner.activeSnapshots.get(id)) : void 0;
      try {
        const id = owner.client.apiRequest("createModuleResolver", {
          compilerOptions: prepareCompilerOptions(compilerOptions, owner.getCurrentDirectory()),
          moduleResolutions: options?.moduleResolutions,
          resolveModuleNameCallback: callback?.name
        });
        return ModuleResolver.create(id, owner.client, callback?.dispose);
      } catch (error2) {
        callback?.dispose();
        throw error2;
      }
    }, function* (compilerOptions, options) {
      yield* owner.ensureInitialized.gen();
      const callback = options?.resolveModuleName ? registerModuleResolutionCallback(owner.client, options.resolveModuleName, (id) => owner.activeSnapshots.get(id)) : void 0;
      try {
        const id = yield* apiRequest("createModuleResolver", {
          compilerOptions: prepareCompilerOptions(compilerOptions, owner.getCurrentDirectory()),
          moduleResolutions: options?.moduleResolutions,
          resolveModuleNameCallback: callback?.name
        });
        return ModuleResolver.create(id, owner.client, callback?.dispose);
      } catch (error2) {
        callback?.dispose();
        throw error2;
      }
    });
  }
  clearSourceFileCache() {
    this.sourceFileCache.clear();
  }
  get runWithTemporaryFileUpdate() {
    const owner = this;
    return cacheGeneratorMethod(owner, "runWithTemporaryFileUpdate", function(baseSnapshot, file, newText, cb) {
      owner.ensureInitialized();
      if (owner.activeSnapshots.get(baseSnapshot.id) !== baseSnapshot || baseSnapshot.isDisposed()) {
        throw new Error("Cannot run a temporary file update on an inactive snapshot");
      }
      const snapshot = baseSnapshot.update({
        fileSystem: {
          kind: "layer",
          files: { [resolveFileName(file)]: newText }
        },
        ensurePrograms: true
      });
      try {
        cb(snapshot);
      } finally {
        snapshot.dispose();
      }
    }, function* (baseSnapshot, file, newText, cb) {
      yield* owner.ensureInitialized.gen();
      if (owner.activeSnapshots.get(baseSnapshot.id) !== baseSnapshot || baseSnapshot.isDisposed()) {
        throw new Error("Cannot run a temporary file update on an inactive snapshot");
      }
      const snapshot = yield* baseSnapshot.update.gen({
        fileSystem: {
          kind: "layer",
          files: { [resolveFileName(file)]: newText }
        },
        ensurePrograms: true
      });
      try {
        yield* cb(snapshot) ?? [];
      } finally {
        yield* snapshot.dispose.gen();
      }
    });
  }
  /**
   * Returns a snapshot of collected timing information for requests made
   * through this API instance: client-measured round-trip latency and bytes
   * transferred, folded together with the server's own per-request processing
   * time and an estimated transport overhead (round-trip minus server time).
   *
   * Fetching the snapshot issues a lightweight request to the server to
   * retrieve its timing collection. Collection must be enabled via the
   * `collectTiming` option or `TS_API_TIMING_DIR` environment variable; when
   * it is not, the returned snapshot has `enabled: false` and zeroed totals.
   */
  get getTimingInfo() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTimingInfo", function() {
      return owner.client.getTimingInfo();
    }, function* () {
      return owner.client.getTimingInfo();
    });
  }
  /** Clears all accumulated timing totals and recent-request history, on both the client and the server. */
  get resetTimingInfo() {
    const owner = this;
    return cacheGeneratorMethod(owner, "resetTimingInfo", function() {
      return owner.client.resetTimingInfo();
    }, function* () {
      return owner.client.resetTimingInfo();
    });
  }
  /** Creates a program from current filesystem state. */
  get createProgram() {
    const owner = this;
    return cacheGeneratorMethod(owner, "createProgram", function(rootFiles, compilerOptions, createProgramOptions) {
      owner.ensureInitialized();
      const snapshot = owner.createSnapshot({
        createPrograms: [{ rootFiles, compilerOptions, options: createProgramOptions }]
      });
      const program = snapshot.operation.createdPrograms[0];
      if (!program) {
        snapshot.dispose();
        throw new Error("createProgram did not return a project");
      }
      program.setOwnedSnapshot(snapshot);
      return program;
    }, function* (rootFiles, compilerOptions, createProgramOptions) {
      yield* owner.ensureInitialized.gen();
      const snapshot = yield* owner.createSnapshot.gen({
        createPrograms: [{ rootFiles, compilerOptions, options: createProgramOptions }]
      });
      const program = snapshot.operation.createdPrograms[0];
      if (!program) {
        yield* snapshot.dispose.gen();
        throw new Error("createProgram did not return a project");
      }
      program.setOwnedSnapshot(snapshot);
      return program;
    });
  }
};
function isRemoteNode(node) {
  return node instanceof RemoteNode;
}
function getRemoteSourceFile(node) {
  if (!isRemoteNode(node))
    return void 0;
  const file = node.getSourceFile();
  return file instanceof RemoteSourceFile && file.api ? file : void 0;
}
function getNodeAPI(node) {
  const api = getRemoteSourceFile(node)?.api;
  if (!api)
    return void 0;
  if (!(api instanceof API))
    throw new Error("Source file does not belong to the sync API");
  return api;
}
function getSymbol(node) {
  const api = getNodeAPI(node);
  if (!api)
    throw new Error("Source file not found for declaration");
  return api.getSymbol(node);
}
function* getSymbolGenerator(node) {
  const api = getNodeAPI(node);
  if (!api)
    throw new Error("Source file not found for declaration");
  return yield* api.getSymbol.gen(node);
}
getSymbol.gen = getSymbolGenerator;
var RetainedSourceFile = class _RetainedSourceFile {
  sourceFile;
  lease;
  onDispose;
  disposed = false;
  disposePromise;
  /** @internal */
  static create(sourceFile, lease, onDispose) {
    return new _RetainedSourceFile(sourceFile, lease, onDispose);
  }
  constructor(sourceFile, lease, onDispose) {
    this.sourceFile = sourceFile;
    this.lease = lease;
    this.onDispose = onDispose;
  }
  [globalThis.Symbol.dispose]() {
    this.dispose();
  }
  get dispose() {
    const owner = this;
    return cacheGeneratorMethod(owner, "dispose", function() {
      return owner.disposePromise ??= owner.disposeWorker();
    }, function* () {
      return owner.disposePromise ??= yield* owner.disposeWorker.gen();
    });
  }
  get disposeWorker() {
    const owner = this;
    return cacheGeneratorMethod(owner, "disposeWorker", function() {
      if (owner.disposed)
        return;
      const api = getNodeAPI(owner.sourceFile);
      if (!api)
        throw new Error("Retained source file has no owning API");
      owner.disposed = true;
      try {
        api.client.apiRequest("releaseSourceFile", { lease: owner.lease });
      } finally {
        owner.onDispose();
      }
    }, function* () {
      if (owner.disposed)
        return;
      const api = getNodeAPI(owner.sourceFile);
      if (!api)
        throw new Error("Retained source file has no owning API");
      owner.disposed = true;
      try {
        yield* apiRequest("releaseSourceFile", { lease: owner.lease });
      } finally {
        owner.onDispose();
      }
    });
  }
};
var DebugHandlers = class _DebugHandlers {
  client;
  ensureInitialized;
  /** @internal */
  static create(client, ensureInitialized) {
    return new _DebugHandlers(client, ensureInitialized);
  }
  constructor(client, ensureInitialized) {
    this.client = client;
    this.ensureInitialized = ensureInitialized;
  }
  get startCPUProfile() {
    const owner = this;
    return cacheGeneratorMethod(owner, "startCPUProfile", function(dir) {
      owner.ensureInitialized();
      owner.client.apiRequest("startCPUProfile", { dir });
    }, function* (dir) {
      yield* owner.ensureInitialized.gen();
      yield* apiRequest("startCPUProfile", { dir });
    });
  }
  get stopCPUProfile() {
    const owner = this;
    return cacheGeneratorMethod(owner, "stopCPUProfile", function() {
      owner.ensureInitialized();
      const result = owner.client.apiRequest(
        "stopCPUProfile",
        /*params*/
        null
      );
      return result.file;
    }, function* () {
      yield* owner.ensureInitialized.gen();
      const result = yield* apiRequest("stopCPUProfile", null);
      return result.file;
    });
  }
  get saveHeapProfile() {
    const owner = this;
    return cacheGeneratorMethod(owner, "saveHeapProfile", function(dir) {
      owner.ensureInitialized();
      const result = owner.client.apiRequest("saveHeapProfile", { dir });
      return result.file;
    }, function* (dir) {
      yield* owner.ensureInitialized.gen();
      const result = yield* apiRequest("saveHeapProfile", { dir });
      return result.file;
    });
  }
};
var Snapshot = class _Snapshot {
  id;
  operation;
  projectMap;
  toPath;
  api;
  disposed = false;
  disposePromise;
  onDispose;
  snapshotRegistry;
  projectDataMap;
  updateSnapshot;
  get client() {
    return this.api.client;
  }
  /** @internal */
  static create(data, toPath, api, onDispose, updateSnapshot, baseSnapshot) {
    return new _Snapshot(data, toPath, api, onDispose, updateSnapshot, baseSnapshot);
  }
  constructor(data, toPath, api, onDispose, updateSnapshot, baseSnapshot) {
    this.id = data.snapshot;
    this.api = api;
    this.toPath = toPath;
    this.onDispose = onDispose;
    this.updateSnapshot = updateSnapshot;
    this.projectMap = /* @__PURE__ */ new Map();
    const projectDataMap = new Map(baseSnapshot?.projectDataMap);
    for (const projectId of data.changes?.removedProjects ?? []) {
      projectDataMap.delete(projectId);
    }
    for (const projectData of data.projects) {
      projectDataMap.set(projectData.id, projectData);
    }
    this.projectDataMap = new Map([...projectDataMap].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    this.snapshotRegistry = new SnapshotObjectRegistry(this.id);
    for (const projData of this.projectDataMap.values()) {
      const project = Project.create(projData, this.id, toPath, api, this.snapshotRegistry);
      this.projectMap.set(projData.id, project);
    }
    this.operation = {
      createdPrograms: data.operation.createdPrograms?.map((projectId) => this.requireProject(projectId).program),
      openedFiles: data.operation.openedFiles?.map((result) => ({ project: this.requireProject(result.project) }))
    };
  }
  getProjects() {
    this.ensureNotDisposed();
    return [...this.projectMap.values()];
  }
  getConfiguredProject(configFileName) {
    this.ensureNotDisposed();
    const id = this.toPath(configFileName);
    return this.projectMap.get(id);
  }
  getProject(projectId) {
    this.ensureNotDisposed();
    return this.projectMap.get(projectId);
  }
  getProgram(projectId) {
    return this.getProject(projectId)?.program;
  }
  /**
   * Creates a snapshot using this snapshot's projects and incremental state.
   * Use `createFileSystemFromSnapshot(source)` from the filesystem API as `fileSystem`
   * to overlay another snapshot's retained request entries without replaying
   * intermediate updates. Changes and program reuse are relative to this snapshot.
   */
  get update() {
    const owner = this;
    function update2(params) {
      owner.ensureNotDisposed();
      return owner.updateSnapshot(params);
    }
    function* gen(params) {
      owner.ensureNotDisposed();
      return yield* owner.updateSnapshot.gen(params);
    }
    return cacheGeneratorMethod(owner, "update", update2, gen);
  }
  /**
   * Gets the default project for a given file from the configured projects and
   * inferred project already loaded in the snapshot. Synthetic projects are not
   * considered. Files that have been opened with `openFiles` are guaranteed to
   * have a result.
   */
  get getDefaultProjectForFile() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getDefaultProjectForFile", function(file) {
      owner.ensureNotDisposed();
      const data = owner.client.apiRequest("getDefaultProjectForFile", {
        snapshot: owner.id,
        file
      });
      if (!data)
        return void 0;
      return owner.projectMap.get(data.id);
    }, function* (file) {
      owner.ensureNotDisposed();
      const data = yield* apiRequest("getDefaultProjectForFile", {
        snapshot: owner.id,
        file
      });
      if (!data)
        return void 0;
      return owner.projectMap.get(data.id);
    });
  }
  [globalThis.Symbol.dispose]() {
    this.dispose();
  }
  get dispose() {
    const owner = this;
    return cacheGeneratorMethod(owner, "dispose", function() {
      return owner.disposePromise ??= owner.disposeWorker();
    }, function* () {
      return owner.disposePromise ??= yield* owner.disposeWorker.gen();
    });
  }
  get disposeWorker() {
    const owner = this;
    return cacheGeneratorMethod(owner, "disposeWorker", function() {
      if (owner.disposed)
        return;
      owner.disposed = true;
      for (const project of owner.projectMap.values()) {
        project.dispose();
      }
      owner.projectMap.clear();
      owner.snapshotRegistry.clear();
      try {
        owner.client.apiRequest("release", { snapshot: owner.id });
      } finally {
        owner.onDispose();
      }
    }, function* () {
      if (owner.disposed)
        return;
      owner.disposed = true;
      for (const project of owner.projectMap.values()) {
        project.dispose();
      }
      owner.projectMap.clear();
      owner.snapshotRegistry.clear();
      try {
        yield* apiRequest("release", { snapshot: owner.id });
      } finally {
        owner.onDispose();
      }
    });
  }
  isDisposed() {
    return this.disposed;
  }
  ensureNotDisposed() {
    if (this.disposed) {
      throw new Error("Snapshot is disposed");
    }
  }
  requireProject(projectId) {
    const project = this.projectMap.get(projectId);
    if (!project) {
      throw new Error(`Snapshot operation returned unknown project '${projectId}'`);
    }
    return project;
  }
};
var ModuleResolver = class _ModuleResolver {
  id;
  client;
  disposeCallback;
  disposed = false;
  /** @internal */
  static create(id, client, disposeCallback) {
    return new _ModuleResolver(id, client, disposeCallback);
  }
  constructor(id, client, disposeCallback) {
    this.id = id;
    this.client = client;
    this.disposeCallback = disposeCallback;
  }
  get resolveModuleName() {
    const owner = this;
    return cacheGeneratorMethod(owner, "resolveModuleName", function(moduleName, containingDirectory, resolutionMode, options) {
      owner.ensureNotDisposed();
      if (options?.snapshot instanceof Snapshot && options.snapshot.isDisposed()) {
        throw new Error("Snapshot is disposed");
      }
      return owner.client.apiRequest("resolveModuleName", {
        snapshot: options?.snapshot instanceof Snapshot ? options.snapshot.id : void 0,
        inProgressSnapshot: typeof options?.snapshot === "number" ? -options.snapshot : void 0,
        resolver: owner.id,
        moduleName,
        containingDirectory,
        resolutionMode
      });
    }, function* (moduleName, containingDirectory, resolutionMode, options) {
      owner.ensureNotDisposed();
      if (options?.snapshot instanceof Snapshot && options.snapshot.isDisposed()) {
        throw new Error("Snapshot is disposed");
      }
      return yield* apiRequest("resolveModuleName", {
        snapshot: options?.snapshot instanceof Snapshot ? options.snapshot.id : void 0,
        inProgressSnapshot: typeof options?.snapshot === "number" ? -options.snapshot : void 0,
        resolver: owner.id,
        moduleName,
        containingDirectory,
        resolutionMode
      });
    });
  }
  /** Resolves a type directive using this resolver's options and the selected snapshot or live filesystem. */
  get resolveTypeReferenceDirective() {
    const owner = this;
    return cacheGeneratorMethod(owner, "resolveTypeReferenceDirective", function(typeReferenceDirectiveName, containingFile, resolutionMode, options) {
      owner.ensureNotDisposed();
      if (options?.snapshot instanceof Snapshot && options.snapshot.isDisposed()) {
        throw new Error("Snapshot is disposed");
      }
      return owner.client.apiRequest("resolveTypeReferenceDirective", {
        snapshot: options?.snapshot instanceof Snapshot ? options.snapshot.id : void 0,
        inProgressSnapshot: typeof options?.snapshot === "number" ? -options.snapshot : void 0,
        resolver: owner.id,
        typeReferenceDirectiveName,
        containingFile,
        resolutionMode
      });
    }, function* (typeReferenceDirectiveName, containingFile, resolutionMode, options) {
      owner.ensureNotDisposed();
      if (options?.snapshot instanceof Snapshot && options.snapshot.isDisposed()) {
        throw new Error("Snapshot is disposed");
      }
      return yield* apiRequest("resolveTypeReferenceDirective", {
        snapshot: options?.snapshot instanceof Snapshot ? options.snapshot.id : void 0,
        inProgressSnapshot: typeof options?.snapshot === "number" ? -options.snapshot : void 0,
        resolver: owner.id,
        typeReferenceDirectiveName,
        containingFile,
        resolutionMode
      });
    });
  }
  [globalThis.Symbol.dispose]() {
    return this.dispose();
  }
  get dispose() {
    const owner = this;
    return cacheGeneratorMethod(owner, "dispose", function() {
      if (owner.disposed)
        return;
      owner.client.apiRequest("releaseModuleResolver", { resolver: owner.id });
      owner.disposed = true;
      owner.disposeCallback?.();
    }, function* () {
      if (owner.disposed)
        return;
      yield* apiRequest("releaseModuleResolver", { resolver: owner.id });
      owner.disposed = true;
      owner.disposeCallback?.();
    });
  }
  /** @internal */
  ensureNotDisposed() {
    if (this.disposed)
      throw new Error("ModuleResolver is disposed");
  }
};
var SnapshotObjectRegistry = class {
  symbols = /* @__PURE__ */ new Map();
  nodeHandles = /* @__PURE__ */ new Map();
  projectRegistries = /* @__PURE__ */ new Map();
  snapshotId;
  disposed = false;
  constructor(snapshotId) {
    this.snapshotId = snapshotId;
  }
  addProjectRegistry(registry) {
    this.projectRegistries.set(registry.project.handle, registry);
  }
  getOrCreateSymbol(data) {
    const reference = data.reference;
    if (reference.kind !== SymbolOwnerKind.Snapshot)
      throw new Error(`Symbol ${reference.id} is not snapshot-owned`);
    let symbol = this.symbols.get(reference.id);
    if (!symbol) {
      if (reference.snapshot !== this.snapshotId) {
        throw new Error(`Symbol ${reference.id} belongs to snapshot ${reference.snapshot}, not ${this.snapshotId}`);
      }
      const registry = this.projectRegistries.get(reference.project);
      if (!registry)
        throw new Error(`Symbol ${reference.id} references unknown project '${reference.project}'`);
      symbol = Symbol2.create(data, { kind: SymbolOwnerKind.Snapshot, registry });
      this.symbols.set(reference.id, symbol);
    }
    return symbol;
  }
  getSymbol(id) {
    return this.symbols.get(id);
  }
  getOrCreateNodeHandle(handle, project) {
    let node = this.nodeHandles.get(handle);
    if (!node) {
      node = NodeHandle.create(handle, project);
      if (!this.disposed)
        this.nodeHandles.set(handle, node);
    }
    return node;
  }
  clear() {
    this.disposed = true;
    this.symbols.clear();
    this.nodeHandles.clear();
  }
};
var ProjectObjectRegistry = class {
  snapshotId;
  project;
  snapshotRegistry;
  types = /* @__PURE__ */ new Map();
  conditionalRoots = /* @__PURE__ */ new Map();
  signatures = /* @__PURE__ */ new Map();
  disposed = false;
  get client() {
    return this.project.api.client;
  }
  get sourceFileCache() {
    return this.project.api.sourceFileCache;
  }
  constructor(snapshotId, project, snapshotRegistry) {
    this.snapshotId = snapshotId;
    this.project = project;
    this.snapshotRegistry = snapshotRegistry;
    snapshotRegistry.addProjectRegistry(this);
  }
  getOrCreateSymbol(data) {
    this.ensureNotDisposed();
    validateSymbolResponse(data);
    const reference = data.reference;
    if (reference.kind === SymbolOwnerKind.Snapshot) {
      return this.snapshotRegistry.getOrCreateSymbol(data);
    }
    const record = this.sourceFileCache.getOrCreateRecord(reference.file, this.snapshotId, this.project.id);
    return this.sourceFileCache.getOrCreateSymbol(record, reference.file, reference.id, () => Symbol2.create(data, {
      kind: SymbolOwnerKind.File,
      owner: { record, api: this.project.api }
    }));
  }
  /** Find an already-interned symbol and retain its file record for this registry. */
  getCachedSymbol(reference) {
    this.ensureNotDisposed();
    if (reference.file === void 0) {
      return this.snapshotRegistry.getSymbol(reference.id);
    }
    const record = this.sourceFileCache.findRecord(reference.file);
    const symbol = record?.symbolsById.get(reference.id);
    if (record && symbol) {
      this.sourceFileCache.retainRecord(record, this.snapshotId, this.project.id);
    }
    return symbol;
  }
  getOrCreateType(data) {
    let type = this.types.get(data.id);
    if (!type) {
      type = new TypeObject(data, this);
      this.types.set(data.id, type);
    }
    return type;
  }
  getType(id) {
    return this.types.get(id);
  }
  createNodeHandle(handle) {
    return this.snapshotRegistry.getOrCreateNodeHandle(handle, this.project);
  }
  getOrCreateSignature(data) {
    let sig = this.signatures.get(data.id);
    if (!sig) {
      sig = Signature.create(data, this.project, this);
      this.signatures.set(data.id, sig);
    }
    return sig;
  }
  getSignature(id) {
    return this.signatures.get(id);
  }
  clear() {
    this.disposed = true;
    this.types.clear();
    this.conditionalRoots.clear();
    this.signatures.clear();
  }
  ensureNotDisposed() {
    if (this.disposed)
      throw new Error("Project object registry is disposed");
  }
  get fetchConditionalRoot() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchConditionalRoot", function(type, node) {
      owner.ensureNotDisposed();
      const cached = owner.conditionalRoots.get(node);
      if (cached)
        return cached;
      const data = owner.client.apiRequest("getRootOfConditionalType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        objectId: type.id
      });
      owner.ensureNotDisposed();
      let root = owner.conditionalRoots.get(node);
      if (!root) {
        root = new ConditionalTypeRootObject(data, node, owner);
        owner.conditionalRoots.set(node, root);
      }
      return root;
    }, function* (type, node) {
      owner.ensureNotDisposed();
      const cached = owner.conditionalRoots.get(node);
      if (cached)
        return cached;
      const data = yield* apiRequest("getRootOfConditionalType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        objectId: type.id
      });
      owner.ensureNotDisposed();
      let root = owner.conditionalRoots.get(node);
      if (!root) {
        root = new ConditionalTypeRootObject(data, node, owner);
        owner.conditionalRoots.set(node, root);
      }
      return root;
    });
  }
  get fetchOptionalType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchOptionalType", function(source, method, handle) {
      if (handle !== false) {
        if (!handle)
          return void 0;
        const cached = owner.getType(handle);
        if (cached)
          return cached;
      }
      const data = owner.client.apiRequest(method, {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        objectId: source.id
      });
      if (!data)
        return void 0;
      return owner.getOrCreateType(data);
    }, function* (source, method, handle) {
      if (handle !== false) {
        if (!handle)
          return void 0;
        const cached = owner.getType(handle);
        if (cached)
          return cached;
      }
      const data = yield* apiRequest(method, {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        objectId: source.id
      });
      if (!data)
        return void 0;
      return owner.getOrCreateType(data);
    });
  }
  get fetchType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchType", function(source, method, handle) {
      const result = owner.fetchOptionalType(source, method, handle);
      if (result === void 0)
        throw new Error(`${method} returned no type for ${source.constructor.name} ${source.id}`);
      return result;
    }, function* (source, method, handle) {
      const result = yield* owner.fetchOptionalType.gen(source, method, handle);
      if (result === void 0)
        throw new Error(`${method} returned no type for ${source.constructor.name} ${source.id}`);
      return result;
    });
  }
  get fetchSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchSymbol", function(source, method, reference) {
      if (!reference)
        return void 0;
      const cached = owner.getCachedSymbol(reference);
      if (cached)
        return cached;
      const data = source instanceof Symbol2 ? owner.client.apiRequest(method, { symbol: source.reference }) : owner.client.apiRequest(method, {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        objectId: source.id
      });
      if (!data)
        throw new Error(`${method} returned null symbol for ${source.constructor.name} ${source.id}`);
      return owner.getOrCreateSymbol(data);
    }, function* (source, method, reference) {
      if (!reference)
        return void 0;
      const cached = owner.getCachedSymbol(reference);
      if (cached)
        return cached;
      const data = source instanceof Symbol2 ? yield* apiRequest(method, { symbol: source.reference }) : yield* apiRequest(method, {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        objectId: source.id
      });
      if (!data)
        throw new Error(`${method} returned null symbol for ${source.constructor.name} ${source.id}`);
      return owner.getOrCreateSymbol(data);
    });
  }
  get fetchSignature() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchSignature", function(source, method, handle) {
      if (!handle)
        return void 0;
      const cached = owner.getSignature(handle);
      if (cached)
        return cached;
      const data = owner.client.apiRequest(method, {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        objectId: source.id
      });
      if (!data)
        throw new Error(`${method} returned null signature for ${source.constructor.name} ${source.id}`);
      return owner.getOrCreateSignature(data);
    }, function* (source, method, handle) {
      if (!handle)
        return void 0;
      const cached = owner.getSignature(handle);
      if (cached)
        return cached;
      const data = yield* apiRequest(method, {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        objectId: source.id
      });
      if (!data)
        throw new Error(`${method} returned null signature for ${source.constructor.name} ${source.id}`);
      return owner.getOrCreateSignature(data);
    });
  }
  get fetchTypes() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchTypes", function(source, method, handles) {
      if (handles) {
        const result = new Array(handles.length);
        let allCached = true;
        for (let i = 0; i < handles.length; i++) {
          const cached = owner.getType(handles[i]);
          if (!cached) {
            allCached = false;
            break;
          }
          result[i] = cached;
        }
        if (allCached)
          return result;
      }
      const typesData = owner.client.apiRequest(method, {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        objectId: source.id
      });
      if (typesData == void 0)
        return [];
      else
        return typesData.map((data) => owner.getOrCreateType(data));
    }, function* (source, method, handles) {
      if (handles) {
        const result = new Array(handles.length);
        let allCached = true;
        for (let i = 0; i < handles.length; i++) {
          const cached = owner.getType(handles[i]);
          if (!cached) {
            allCached = false;
            break;
          }
          result[i] = cached;
        }
        if (allCached)
          return result;
      }
      const typesData = yield* apiRequest(method, {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        objectId: source.id
      });
      if (typesData == void 0)
        return [];
      else
        return typesData.map((data) => owner.getOrCreateType(data));
    });
  }
  get fetchSymbols() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchSymbols", function(source, method, references) {
      if (references) {
        const result = new Array(references.length);
        for (let i = 0; i < references.length; i++) {
          const cached = owner.getCachedSymbol(references[i]);
          if (!cached) {
            return owner.fetchSymbolsFromServer(source, method);
          }
          result[i] = cached;
        }
        return result;
      }
      return owner.fetchSymbolsFromServer(source, method);
    }, function* (source, method, references) {
      if (references) {
        const result = new Array(references.length);
        for (let i = 0; i < references.length; i++) {
          const cached = owner.getCachedSymbol(references[i]);
          if (!cached) {
            return yield* owner.fetchSymbolsFromServer.gen(source, method);
          }
          result[i] = cached;
        }
        return result;
      }
      return yield* owner.fetchSymbolsFromServer.gen(source, method);
    });
  }
  get fetchSymbolsFromServer() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchSymbolsFromServer", function(source, method) {
      const data = source instanceof Symbol2 ? owner.client.apiRequest(method, { symbol: source.reference }) : owner.client.apiRequest(method, {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        objectId: source.id
      });
      return data?.map((symbol) => owner.getOrCreateSymbol(symbol)) ?? [];
    }, function* (source, method) {
      const data = source instanceof Symbol2 ? yield* apiRequest(method, { symbol: source.reference }) : yield* apiRequest(method, {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        objectId: source.id
      });
      return data?.map((symbol) => owner.getOrCreateSymbol(symbol)) ?? [];
    });
  }
  // getBaseTypes is a checker-level endpoint keyed by `type` (not `objectId`),
  // so it cannot go through fetchTypes. This helper reuses that server method.
  get fetchBaseTypes() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchBaseTypes", function(source) {
      const typesData = owner.client.apiRequest("getBaseTypes", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: source.id
      });
      if (typesData == void 0)
        return [];
      return typesData.map((data) => owner.getOrCreateType(data));
    }, function* (source) {
      const typesData = yield* apiRequest("getBaseTypes", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: source.id
      });
      if (typesData == void 0)
        return [];
      return typesData.map((data) => owner.getOrCreateType(data));
    });
  }
  get fetchPropertiesOfType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchPropertiesOfType", function(source) {
      const data = owner.client.apiRequest("getPropertiesOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: source.id
      });
      return data ? data.map((symbol) => owner.getOrCreateSymbol(symbol)) : [];
    }, function* (source) {
      const data = yield* apiRequest("getPropertiesOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: source.id
      });
      return data ? data.map((symbol) => owner.getOrCreateSymbol(symbol)) : [];
    });
  }
  get fetchApparentPropertiesOfType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchApparentPropertiesOfType", function(source) {
      const data = owner.client.apiRequest("getApparentPropertiesOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        objectId: source.id
      });
      return data ? data.map((symbol) => owner.getOrCreateSymbol(symbol)) : [];
    }, function* (source) {
      const data = yield* apiRequest("getApparentPropertiesOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        objectId: source.id
      });
      return data ? data.map((symbol) => owner.getOrCreateSymbol(symbol)) : [];
    });
  }
  get fetchPropertyOfType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchPropertyOfType", function(source, name) {
      const data = owner.client.apiRequest("getPropertyOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: source.id,
        name
      });
      return data ? owner.getOrCreateSymbol(data) : void 0;
    }, function* (source, name) {
      const data = yield* apiRequest("getPropertyOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: source.id,
        name
      });
      return data ? owner.getOrCreateSymbol(data) : void 0;
    });
  }
  get fetchSignaturesOfType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchSignaturesOfType", function(source, kind) {
      const data = owner.client.apiRequest("getSignaturesOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: source.id,
        kind
      });
      return data.map((signature) => owner.getOrCreateSignature(signature));
    }, function* (source, kind) {
      const data = yield* apiRequest("getSignaturesOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: source.id,
        kind
      });
      return data.map((signature) => owner.getOrCreateSignature(signature));
    });
  }
  get fetchIndexInfosOfType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchIndexInfosOfType", function(source) {
      const data = owner.client.apiRequest("getIndexInfosOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: source.id
      });
      if (!data)
        return [];
      return data.map((info) => ({
        keyType: owner.getOrCreateType(info.keyType),
        valueType: owner.getOrCreateType(info.valueType),
        isReadonly: info.isReadonly ?? false,
        declaration: info.declaration ? owner.createNodeHandle(info.declaration) : void 0
      }));
    }, function* (source) {
      const data = yield* apiRequest("getIndexInfosOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: source.id
      });
      if (!data)
        return [];
      return data.map((info) => ({
        keyType: owner.getOrCreateType(info.keyType),
        valueType: owner.getOrCreateType(info.valueType),
        isReadonly: info.isReadonly ?? false,
        declaration: info.declaration ? owner.createNodeHandle(info.declaration) : void 0
      }));
    });
  }
  get fetchTypeParameterAtPosition() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchTypeParameterAtPosition", function(source, pos) {
      const data = owner.client.apiRequest("getTypeParameterAtPosition", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        signature: source.id,
        index: pos
      });
      return owner.getOrCreateType(data);
    }, function* (source, pos) {
      const data = yield* apiRequest("getTypeParameterAtPosition", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        signature: source.id,
        index: pos
      });
      return owner.getOrCreateType(data);
    });
  }
};
var Project = class _Project {
  /** @internal */
  api;
  id;
  /**
   * Server identity for this project's lifetime across snapshots.
   * @internal
   */
  handle;
  configFileName;
  currentDirectory;
  dirty;
  parsedCommandLine;
  program;
  checker;
  languageService;
  /** @internal */
  static create(data, snapshotId, toPath, api, snapshotRegistry) {
    return new _Project(data, snapshotId, toPath, api, snapshotRegistry);
  }
  constructor(data, snapshotId, toPath, api, snapshotRegistry) {
    this.id = data.id;
    this.handle = data.handle;
    this.api = api;
    this.configFileName = data.configFileName;
    this.currentDirectory = data.currentDirectory;
    this.dirty = data.dirty;
    if (!data.parsedCommandLine?.options) {
      throw new Error(`Project '${data.configFileName}' has no parsed command line`);
    }
    this.parsedCommandLine = data.parsedCommandLine;
    this.program = Program.create(snapshotId, this, toPath);
    const objectRegistry = new ProjectObjectRegistry(snapshotId, this, snapshotRegistry);
    this.checker = Checker.create(snapshotId, this, objectRegistry);
    this.languageService = LanguageService.create(snapshotId, this, objectRegistry);
  }
  dispose() {
    this.checker.dispose();
  }
};
var LanguageService = class _LanguageService {
  snapshotId;
  project;
  objectRegistry;
  get client() {
    return this.project.api.client;
  }
  /** @internal */
  static create(snapshotId, project, objectRegistry) {
    return new _LanguageService(snapshotId, project, objectRegistry);
  }
  constructor(snapshotId, project, objectRegistry) {
    this.snapshotId = snapshotId;
    this.project = project;
    this.objectRegistry = objectRegistry;
  }
  get getImportAdderEdits() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getImportAdderEdits", function(file, actions) {
      const requestActions = actions.map((action) => {
        switch (action.kind) {
          case "importSymbol":
            const importSymbolAction = {
              kind: "importSymbol",
              symbol: action.symbol.reference
            };
            if (action.isValidTypeOnlyUseSite !== void 0) {
              importSymbolAction.isValidTypeOnlyUseSite = action.isValidTypeOnlyUseSite;
            }
            return importSymbolAction;
          default:
            return assertNever(action.kind);
        }
      });
      const data = owner.client.apiRequest("getImportAdderEdits", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        actions: requestActions
      });
      return data ?? [];
    }, function* (file, actions) {
      const requestActions = actions.map((action) => {
        switch (action.kind) {
          case "importSymbol":
            const importSymbolAction = {
              kind: "importSymbol",
              symbol: action.symbol.reference
            };
            if (action.isValidTypeOnlyUseSite !== void 0) {
              importSymbolAction.isValidTypeOnlyUseSite = action.isValidTypeOnlyUseSite;
            }
            return importSymbolAction;
          default:
            return assertNever(action.kind);
        }
      });
      const data = yield* apiRequest("getImportAdderEdits", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        actions: requestActions
      });
      return data ?? [];
    });
  }
  get getImportEditsForSymbols() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getImportEditsForSymbols", function(file, symbols, options = {}) {
      return owner.getImportAdderEdits(file, symbols.map((symbol) => {
        if (options.isValidTypeOnlyUseSite !== void 0) {
          return {
            kind: "importSymbol",
            symbol,
            isValidTypeOnlyUseSite: options.isValidTypeOnlyUseSite
          };
        }
        return {
          kind: "importSymbol",
          symbol
        };
      }));
    }, function* (file, symbols, options = {}) {
      return yield* owner.getImportAdderEdits.gen(file, symbols.map((symbol) => {
        if (options.isValidTypeOnlyUseSite !== void 0) {
          return {
            kind: "importSymbol",
            symbol,
            isValidTypeOnlyUseSite: options.isValidTypeOnlyUseSite
          };
        }
        return {
          kind: "importSymbol",
          symbol
        };
      }));
    });
  }
  get getReferencedSymbolsForNode() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getReferencedSymbolsForNode", function(node, position) {
      const data = owner.client.apiRequest("getReferencedSymbolsForNode", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        node: getNodeRequestHandle(node),
        position
      });
      return (data ?? []).map((entry) => ({
        definition: owner.objectRegistry.createNodeHandle(entry.definition),
        symbol: entry.symbol ? owner.objectRegistry.getOrCreateSymbol(entry.symbol) : void 0,
        references: (entry.references ?? []).map((h) => owner.objectRegistry.createNodeHandle(h))
      }));
    }, function* (node, position) {
      const data = yield* apiRequest("getReferencedSymbolsForNode", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        node: getNodeRequestHandle(node),
        position
      });
      return (data ?? []).map((entry) => ({
        definition: owner.objectRegistry.createNodeHandle(entry.definition),
        symbol: entry.symbol ? owner.objectRegistry.getOrCreateSymbol(entry.symbol) : void 0,
        references: (entry.references ?? []).map((h) => owner.objectRegistry.createNodeHandle(h))
      }));
    });
  }
  get getSignatureUsage() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getSignatureUsage", function(signatureDecl) {
      const data = owner.client.apiRequest("getSignatureUsages", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        signatureDecl: getNodeRequestHandle(signatureDecl)
      });
      return (data ?? []).map((entry) => ({
        name: owner.objectRegistry.createNodeHandle(entry.name),
        call: entry.call ? owner.objectRegistry.createNodeHandle(entry.call) : void 0
      }));
    }, function* (signatureDecl) {
      const data = yield* apiRequest("getSignatureUsages", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        signatureDecl: getNodeRequestHandle(signatureDecl)
      });
      return (data ?? []).map((entry) => ({
        name: owner.objectRegistry.createNodeHandle(entry.name),
        call: entry.call ? owner.objectRegistry.createNodeHandle(entry.call) : void 0
      }));
    });
  }
  get getCompletionsAtPosition() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getCompletionsAtPosition", function(document, position, options) {
      const data = owner.client.apiRequest("getCompletionsAtPosition", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file: document,
        position,
        triggerCharacter: options?.triggerCharacter,
        includeSymbol: options?.includeSymbol
      });
      if (!data)
        return void 0;
      return {
        isIncomplete: data.isIncomplete,
        entries: data.entries.map((e) => ({
          ...e,
          symbol: e.symbol ? owner.objectRegistry.getOrCreateSymbol(e.symbol) : void 0
        }))
      };
    }, function* (document, position, options) {
      const data = yield* apiRequest("getCompletionsAtPosition", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file: document,
        position,
        triggerCharacter: options?.triggerCharacter,
        includeSymbol: options?.includeSymbol
      });
      if (!data)
        return void 0;
      return {
        isIncomplete: data.isIncomplete,
        entries: data.entries.map((e) => ({
          ...e,
          symbol: e.symbol ? owner.objectRegistry.getOrCreateSymbol(e.symbol) : void 0
        }))
      };
    });
  }
  /**
   * Format a synthesized node with the correct indentation for insertion at a
   * specific position in an existing source file.
   *
   * @param node The synthesized AST node to format.
   * @param file The target file where the node will be inserted.
   * @param position The UTF-16 code-unit offset in the target file for insertion.
   * @returns The formatted text of the node, indented for the insertion position.
   */
  get formatNodeForInsertion() {
    const owner = this;
    return cacheGeneratorMethod(owner, "formatNodeForInsertion", function(node, file, position) {
      const encoded = encodeNode(node);
      const base64 = uint8ArrayToBase64(encoded);
      return owner.client.apiRequest("formatNodeForInsertion", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        position,
        data: base64
      });
    }, function* (node, file, position) {
      const encoded = encodeNode(node);
      const base64 = uint8ArrayToBase64(encoded);
      return yield* apiRequest("formatNodeForInsertion", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        position,
        data: base64
      });
    });
  }
};
var Program = class _Program {
  /** @internal */
  snapshotId;
  id;
  project;
  toPath;
  decoder = new Wtf8Decoder();
  sourceFileMetadataCache = /* @__PURE__ */ new Map();
  ownedSnapshot;
  disposePromise;
  get client() {
    return this.project.api.client;
  }
  get sourceFileCache() {
    return this.project.api.sourceFileCache;
  }
  /** @internal */
  static create(snapshotId, project, toPath) {
    return new _Program(snapshotId, project, toPath);
  }
  constructor(snapshotId, project, toPath) {
    this.snapshotId = snapshotId;
    this.id = project.id;
    this.project = project;
    this.toPath = toPath;
  }
  getCurrentDirectory() {
    return this.project.currentDirectory;
  }
  getCanonicalFileName(fileName) {
    return this.project.api.getCanonicalFileName(fileName);
  }
  getNewLine() {
    return this.project.parsedCommandLine.options.newLine === NewLineKind.CRLF ? "\r\n" : "\n";
  }
  /** @internal */
  setOwnedSnapshot(snapshot) {
    this.ownedSnapshot = snapshot;
  }
  [globalThis.Symbol.dispose]() {
    this.dispose();
  }
  get dispose() {
    const owner = this;
    return cacheGeneratorMethod(owner, "dispose", function() {
      return owner.disposePromise ??= owner.disposeWorker();
    }, function* () {
      return owner.disposePromise ??= yield* owner.disposeWorker.gen();
    });
  }
  get disposeWorker() {
    const owner = this;
    return cacheGeneratorMethod(owner, "disposeWorker", function() {
      const snapshot = owner.ownedSnapshot;
      owner.ownedSnapshot = void 0;
      if (snapshot)
        snapshot.dispose();
    }, function* () {
      const snapshot = owner.ownedSnapshot;
      owner.ownedSnapshot = void 0;
      if (snapshot)
        yield* snapshot.dispose.gen();
    });
  }
  getCompilerOptions() {
    return this.project.parsedCommandLine.options;
  }
  getRootFileNames() {
    return this.project.parsedCommandLine.fileNames;
  }
  getProjectReferences() {
    return this.project.parsedCommandLine.projectReferences;
  }
  get getStatistics() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getStatistics", function() {
      return owner.client.apiRequest("getProgramStatistics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
    }, function* () {
      return yield* apiRequest("getProgramStatistics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
    });
  }
  get getSourceFile() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getSourceFile", function(file) {
      const fileName = resolveFileName(file);
      const path3 = owner.pathKeyForFileName(fileName);
      return owner.getSourceFileWorker(file, path3);
    }, function* (file) {
      const fileName = resolveFileName(file);
      const path3 = owner.pathKeyForFileName(fileName);
      return yield* owner.getSourceFileWorker.gen(file, path3);
    });
  }
  /**
   * Returns the source file for an already-canonical path.
   */
  get getSourceFileByPath() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getSourceFileByPath", function(path3) {
      return owner.getSourceFileWorker(path3, path3);
    }, function* (path3) {
      return yield* owner.getSourceFileWorker.gen(path3, path3);
    });
  }
  get getSourceFileWorker() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getSourceFileWorker", function(file, path3) {
      const retained = owner.sourceFileCache.getRetained(path3, owner.snapshotId, owner.project.id);
      if (retained) {
        return retained;
      }
      const binaryData = owner.client.apiRequestBinary("getSourceFile", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file
      });
      if (!binaryData) {
        return void 0;
      }
      const decoded = new RemoteSourceFile(binaryData, owner.decoder, owner.client.getTimingCollector(), owner.project.api);
      return owner.sourceFileCache.set(decoded, owner.snapshotId, owner.project.id);
    }, function* (file, path3) {
      const retained = owner.sourceFileCache.getRetained(path3, owner.snapshotId, owner.project.id);
      if (retained) {
        return retained;
      }
      const binaryData = sourceFileResponseToUint8Array(yield* apiRequest("getSourceFile", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file
      }));
      if (!binaryData) {
        return void 0;
      }
      const decoded = new RemoteSourceFile(binaryData, owner.decoder, owner.client.getTimingCollector(), owner.project.api);
      return owner.sourceFileCache.set(decoded, owner.snapshotId, owner.project.id);
    });
  }
  get getResolvedModule() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getResolvedModule", function(file, moduleName, mode) {
      const result = owner.client.apiRequest("getResolvedModule", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        moduleName,
        mode
      });
      return result ?? void 0;
    }, function* (file, moduleName, mode) {
      const result = yield* apiRequest("getResolvedModule", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        moduleName,
        mode
      });
      return result ?? void 0;
    });
  }
  get getModeForUsageLocation() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getModeForUsageLocation", function(file, usage) {
      return owner.client.apiRequest("getModeForUsageLocation", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        usage: getNodeRequestHandle(usage)
      });
    }, function* (file, usage) {
      return yield* apiRequest("getModeForUsageLocation", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        usage: getNodeRequestHandle(usage)
      });
    });
  }
  get getModeForResolutionAtIndex() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getModeForResolutionAtIndex", function(file, index) {
      return owner.client.apiRequest("getModeForResolutionAtIndex", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        index
      });
    }, function* (file, index) {
      return yield* apiRequest("getModeForResolutionAtIndex", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        index
      });
    });
  }
  get getResolvedModuleFromModuleSpecifier() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getResolvedModuleFromModuleSpecifier", function(moduleSpecifier, sourceFile) {
      const result = owner.client.apiRequest("getResolvedModuleFromModuleSpecifier", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        moduleSpecifier: getNodeRequestHandle(moduleSpecifier),
        sourceFile
      });
      return result ?? void 0;
    }, function* (moduleSpecifier, sourceFile) {
      const result = yield* apiRequest("getResolvedModuleFromModuleSpecifier", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        moduleSpecifier: getNodeRequestHandle(moduleSpecifier),
        sourceFile
      });
      return result ?? void 0;
    });
  }
  get getResolvedTypeReferenceDirective() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getResolvedTypeReferenceDirective", function(file, typeDirectiveName, mode) {
      const result = owner.client.apiRequest("getResolvedTypeReferenceDirective", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        typeDirectiveName,
        mode
      });
      return result ?? void 0;
    }, function* (file, typeDirectiveName, mode) {
      const result = yield* apiRequest("getResolvedTypeReferenceDirective", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        typeDirectiveName,
        mode
      });
      return result ?? void 0;
    });
  }
  get getResolvedTypeReferenceDirectiveFromTypeReferenceDirective() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getResolvedTypeReferenceDirectiveFromTypeReferenceDirective", function(typeReferenceDirective, sourceFile) {
      const result = owner.client.apiRequest("getResolvedTypeReferenceDirectiveFromTypeReferenceDirective", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        sourceFile,
        typeDirectiveName: typeReferenceDirective.fileName,
        resolutionMode: typeReferenceDirective.resolutionMode
      });
      return result ?? void 0;
    }, function* (typeReferenceDirective, sourceFile) {
      const result = yield* apiRequest("getResolvedTypeReferenceDirectiveFromTypeReferenceDirective", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        sourceFile,
        typeDirectiveName: typeReferenceDirective.fileName,
        resolutionMode: typeReferenceDirective.resolutionMode
      });
      return result ?? void 0;
    });
  }
  get getSourceFileNames() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getSourceFileNames", function() {
      const data = owner.client.apiRequest("getSourceFileNames", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
      return data ?? [];
    }, function* () {
      const data = yield* apiRequest("getSourceFileNames", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
      return data ?? [];
    });
  }
  /**
   * Returns program-stored metadata for the given source file, or `undefined` if the file
   * is not part of the program. Metadata is fetched lazily per file and cached on this
   * `Program` instance.
   */
  get getSourceFileMetadata() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getSourceFileMetadata", function(file) {
      return owner.getSourceFileMetadataByPath(owner.pathKeyForFileName(resolveFileName(file)));
    }, function* (file) {
      return yield* owner.getSourceFileMetadataByPath.gen(owner.pathKeyForFileName(resolveFileName(file)));
    });
  }
  /**
   * Returns program-stored metadata for the source file at the given path, or `undefined`
   * if the file is not part of the program. Like {@link getSourceFileMetadata}, but skips
   * the file name to path conversion. Metadata is fetched lazily per file and cached on
   * this `Program` instance.
   */
  get getSourceFileMetadataByPath() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getSourceFileMetadataByPath", function(path3) {
      let metadata = owner.sourceFileMetadataCache.get(path3);
      if (metadata === void 0) {
        metadata = owner.fetchSourceFileMetadata(path3);
        owner.sourceFileMetadataCache.set(path3, metadata);
      }
      return metadata;
    }, function* (path3) {
      let metadata = owner.sourceFileMetadataCache.get(path3);
      if (metadata === void 0) {
        metadata = yield* owner.fetchSourceFileMetadata.gen(path3);
        owner.sourceFileMetadataCache.set(path3, metadata);
      }
      return metadata;
    });
  }
  get fetchSourceFileMetadata() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchSourceFileMetadata", function(path3) {
      const data = owner.client.apiRequest("getSourceFileMetadata", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file: path3
      });
      return data ?? void 0;
    }, function* (path3) {
      const data = yield* apiRequest("getSourceFileMetadata", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file: path3
      });
      return data ?? void 0;
    });
  }
  pathKeyForFileName(fileName) {
    return this.toPath(fileName, this.project.currentDirectory);
  }
  /**
   * Returns whether the given source file was loaded as part of an external library
   * (e.g. a dependency resolved from `node_modules`). The underlying program metadata is
   * fetched lazily per file and cached on this `Program` instance.
   */
  get isSourceFileFromExternalLibrary() {
    const owner = this;
    return cacheGeneratorMethod(owner, "isSourceFileFromExternalLibrary", function(file) {
      const metadata = owner.getSourceFileMetadataByPath(file.path);
      return metadata?.isFromExternalLibrary ?? false;
    }, function* (file) {
      const metadata = yield* owner.getSourceFileMetadataByPath.gen(file.path);
      return metadata?.isFromExternalLibrary ?? false;
    });
  }
  /**
   * Returns whether the given source file is a default library file (e.g. `lib.d.ts`).
   * The underlying program metadata is fetched lazily per file and cached on this
   * `Program` instance.
   */
  get isSourceFileDefaultLibrary() {
    const owner = this;
    return cacheGeneratorMethod(owner, "isSourceFileDefaultLibrary", function(file) {
      const metadata = owner.getSourceFileMetadataByPath(file.path);
      return metadata?.isDefaultLibrary ?? false;
    }, function* (file) {
      const metadata = yield* owner.getSourceFileMetadataByPath.gen(file.path);
      return metadata?.isDefaultLibrary ?? false;
    });
  }
  /**
   * Get all config source file names associated with this program's project config.
   * Includes the root config file and any extended config files.
   */
  get getConfigFileNames() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getConfigFileNames", function() {
      const data = owner.client.apiRequest("getConfigFileNames", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
      return data ?? [];
    }, function* () {
      const data = yield* apiRequest("getConfigFileNames", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
      return data ?? [];
    });
  }
  /**
   * Get a config source file by file name/URI.
   * This can return the project's root tsconfig file or one of its extended config files.
   */
  get getConfigSourceFile() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getConfigSourceFile", function(file) {
      const binaryData = owner.client.apiRequestBinary("getConfigSourceFile", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file
      });
      if (!binaryData) {
        return void 0;
      }
      return new RemoteSourceFile(
        binaryData,
        owner.decoder,
        /*timing*/
        void 0,
        owner.project.api
      );
    }, function* (file) {
      const binaryData = sourceFileResponseToUint8Array(yield* apiRequest("getConfigSourceFile", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file
      }));
      if (!binaryData) {
        return void 0;
      }
      return new RemoteSourceFile(
        binaryData,
        owner.decoder,
        /*timing*/
        void 0,
        owner.project.api
      );
    });
  }
  /**
   * Get syntactic (parse) diagnostics for specific files or all files.
   * @param file - Optional file(s) to get diagnostics for. If omitted, returns diagnostics for all files.
   */
  get getSyntacticDiagnostics() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getSyntacticDiagnostics", function(file) {
      const files = file === void 0 ? void 0 : Array.isArray(file) ? file : [file];
      const data = owner.client.apiRequest("getSyntacticDiagnostics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        files
      });
      return data ?? [];
    }, function* (file) {
      const files = file === void 0 ? void 0 : Array.isArray(file) ? file : [file];
      const data = yield* apiRequest("getSyntacticDiagnostics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        files
      });
      return data ?? [];
    });
  }
  /**
   * Get binder diagnostics for specific files or all files.
   * @param file - Optional file(s) to get diagnostics for. If omitted, returns diagnostics for all files.
   */
  get getBindDiagnostics() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getBindDiagnostics", function(file) {
      const files = file === void 0 ? void 0 : Array.isArray(file) ? file : [file];
      const data = owner.client.apiRequest("getBindDiagnostics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        files
      });
      return data ?? [];
    }, function* (file) {
      const files = file === void 0 ? void 0 : Array.isArray(file) ? file : [file];
      const data = yield* apiRequest("getBindDiagnostics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        files
      });
      return data ?? [];
    });
  }
  /**
   * Get semantic (type-check) diagnostics for specific files or all files.
   * @param file - Optional file(s) to get diagnostics for. If omitted, returns diagnostics for all files.
   */
  get getSemanticDiagnostics() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getSemanticDiagnostics", function(file) {
      const files = file === void 0 ? void 0 : Array.isArray(file) ? file : [file];
      const data = owner.client.apiRequest("getSemanticDiagnostics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        files
      });
      return data ?? [];
    }, function* (file) {
      const files = file === void 0 ? void 0 : Array.isArray(file) ? file : [file];
      const data = yield* apiRequest("getSemanticDiagnostics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        files
      });
      return data ?? [];
    });
  }
  /**
   * Get suggestion diagnostics for specific files or all files.
   * @param file - Optional file(s) to get diagnostics for. If omitted, returns diagnostics for all files.
   */
  get getSuggestionDiagnostics() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getSuggestionDiagnostics", function(file) {
      const files = file === void 0 ? void 0 : Array.isArray(file) ? file : [file];
      const data = owner.client.apiRequest("getSuggestionDiagnostics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        files
      });
      return data ?? [];
    }, function* (file) {
      const files = file === void 0 ? void 0 : Array.isArray(file) ? file : [file];
      const data = yield* apiRequest("getSuggestionDiagnostics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        files
      });
      return data ?? [];
    });
  }
  /**
   * Get declaration emit diagnostics for specific files or all files.
   * @param file - Optional file(s) to get diagnostics for. If omitted, returns diagnostics for all files.
   */
  get getDeclarationDiagnostics() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getDeclarationDiagnostics", function(file) {
      const files = file === void 0 ? void 0 : Array.isArray(file) ? file : [file];
      const data = owner.client.apiRequest("getDeclarationDiagnostics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        files
      });
      return data ?? [];
    }, function* (file) {
      const files = file === void 0 ? void 0 : Array.isArray(file) ? file : [file];
      const data = yield* apiRequest("getDeclarationDiagnostics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        files
      });
      return data ?? [];
    });
  }
  /**
   * Get program-wide diagnostics for the project, including compiler options diagnostics.
   */
  get getProgramDiagnostics() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getProgramDiagnostics", function() {
      const data = owner.client.apiRequest("getProgramDiagnostics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
      return data ?? [];
    }, function* () {
      const data = yield* apiRequest("getProgramDiagnostics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
      return data ?? [];
    });
  }
  /**
   * Get global (non-file-specific) semantic diagnostics for the project.
   */
  get getGlobalDiagnostics() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getGlobalDiagnostics", function() {
      const data = owner.client.apiRequest("getGlobalDiagnostics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
      return data ?? [];
    }, function* () {
      const data = yield* apiRequest("getGlobalDiagnostics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
      return data ?? [];
    });
  }
  /**
   * Get config file parsing diagnostics for the project.
   */
  get getConfigFileParsingDiagnostics() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getConfigFileParsingDiagnostics", function() {
      const data = owner.client.apiRequest("getConfigFileParsingDiagnostics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
      return data ?? [];
    }, function* () {
      const data = yield* apiRequest("getConfigFileParsingDiagnostics", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
      return data ?? [];
    });
  }
  /**
   * Emits files to the configured filesystem. Layer and host filesystems are
   * written through; full filesystems remain immutable and return emitted
   * files in {@link EmitResult.fileSystem}.
   */
  get emit() {
    const owner = this;
    return cacheGeneratorMethod(owner, "emit", function(emitOnly) {
      const response = owner.client.apiRequest("emit", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        emitOnly
      });
      const fileSystem = response.emittedFilesContents.length ? {
        kind: "layer",
        files: Object.fromEntries(response.emittedFiles.map((fileName, index) => [fileName, response.emittedFilesContents[index]]))
      } : void 0;
      return {
        emitSkipped: response.emitSkipped,
        diagnostics: response.diagnostics,
        emittedFiles: response.emittedFiles,
        fileSystem
      };
    }, function* (emitOnly) {
      const response = yield* apiRequest("emit", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        emitOnly
      });
      const fileSystem = response.emittedFilesContents.length ? {
        kind: "layer",
        files: Object.fromEntries(response.emittedFiles.map((fileName, index) => [fileName, response.emittedFilesContents[index]]))
      } : void 0;
      return {
        emitSkipped: response.emitSkipped,
        diagnostics: response.diagnostics,
        emittedFiles: response.emittedFiles,
        fileSystem
      };
    });
  }
  /**
   * Emits files and returns their contents without writing to the filesystem.
   */
  get emitToString() {
    const owner = this;
    return cacheGeneratorMethod(owner, "emitToString", function(emitOnly) {
      const response = owner.client.apiRequest("emitToString", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        emitOnly
      });
      return toEmitOutput(response);
    }, function* (emitOnly) {
      const response = yield* apiRequest("emitToString", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        emitOnly
      });
      return toEmitOutput(response);
    });
  }
  /**
   * Gets JavaScript output for selected files regardless of project `noEmit`, `emitDeclarationOnly`, and `noEmitOnError` settings.
   */
  get getJavaScriptEmit() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getJavaScriptEmit", function(files) {
      const response = owner.client.apiRequest("getJavaScriptEmit", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        files
      });
      return toEmitOutput(response);
    }, function* (files) {
      const response = yield* apiRequest("getJavaScriptEmit", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        files
      });
      return toEmitOutput(response);
    });
  }
  /**
   * Gets declaration output for selected files regardless of project `noEmit`, `declaration`, `emitDeclarationOnly`, and `noEmitOnError` settings.
   */
  get getDeclarationEmit() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getDeclarationEmit", function(files) {
      const response = owner.client.apiRequest("getDeclarationEmit", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        files
      });
      return toEmitOutput(response);
    }, function* (files) {
      const response = yield* apiRequest("getDeclarationEmit", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        files
      });
      return toEmitOutput(response);
    });
  }
  getProject() {
    return this.project;
  }
};
var BuildOrchestrator = class _BuildOrchestrator {
  client;
  id;
  disposed = false;
  disposePromise;
  onDispose;
  /** @internal */
  static create(client, orchestratorResponse, onDispose) {
    return new _BuildOrchestrator(client, orchestratorResponse, onDispose);
  }
  constructor(client, orchestratorResponse, onDispose) {
    this.client = client;
    this.id = orchestratorResponse.buildOrchestratorID;
    this.onDispose = onDispose;
  }
  [globalThis.Symbol.dispose]() {
    this.dispose();
  }
  get dispose() {
    const owner = this;
    return cacheGeneratorMethod(owner, "dispose", function() {
      return owner.disposePromise ??= owner.disposeWorker();
    }, function* () {
      return owner.disposePromise ??= yield* owner.disposeWorker.gen();
    });
  }
  get disposeWorker() {
    const owner = this;
    return cacheGeneratorMethod(owner, "disposeWorker", function() {
      if (owner.disposed)
        return;
      owner.disposed = true;
      try {
        owner.client.apiRequest("disposeBuildOrchestrator", {
          buildOrchestratorID: owner.id
        });
      } finally {
        owner.onDispose();
      }
    }, function* () {
      if (owner.disposed)
        return;
      owner.disposed = true;
      try {
        yield* apiRequest("disposeBuildOrchestrator", {
          buildOrchestratorID: owner.id
        });
      } finally {
        owner.onDispose();
      }
    });
  }
  get build() {
    const owner = this;
    return cacheGeneratorMethod(owner, "build", function(project) {
      owner.ensureNotDisposed();
      const response = owner.client.apiRequest("build", {
        buildOrchestratorID: owner.id,
        ...project !== void 0 ? { project } : {}
      });
      return response;
    }, function* (project) {
      owner.ensureNotDisposed();
      const response = yield* apiRequest("build", {
        buildOrchestratorID: owner.id,
        ...project !== void 0 ? { project } : {}
      });
      return response;
    });
  }
  get buildReferences() {
    const owner = this;
    return cacheGeneratorMethod(owner, "buildReferences", function(project) {
      owner.ensureNotDisposed();
      const response = owner.client.apiRequest("buildReferences", {
        buildOrchestratorID: owner.id,
        project
      });
      return response;
    }, function* (project) {
      owner.ensureNotDisposed();
      const response = yield* apiRequest("buildReferences", {
        buildOrchestratorID: owner.id,
        project
      });
      return response;
    });
  }
  get clean() {
    const owner = this;
    return cacheGeneratorMethod(owner, "clean", function(project) {
      owner.ensureNotDisposed();
      const response = owner.client.apiRequest("cleanBuild", {
        buildOrchestratorID: owner.id,
        ...project !== void 0 ? { project } : {}
      });
      return response;
    }, function* (project) {
      owner.ensureNotDisposed();
      const response = yield* apiRequest("cleanBuild", {
        buildOrchestratorID: owner.id,
        ...project !== void 0 ? { project } : {}
      });
      return response;
    });
  }
  get cleanReferences() {
    const owner = this;
    return cacheGeneratorMethod(owner, "cleanReferences", function(project) {
      owner.ensureNotDisposed();
      const response = owner.client.apiRequest("cleanReferences", {
        buildOrchestratorID: owner.id,
        ...project !== void 0 ? { project } : {}
      });
      return response;
    }, function* (project) {
      owner.ensureNotDisposed();
      const response = yield* apiRequest("cleanReferences", {
        buildOrchestratorID: owner.id,
        ...project !== void 0 ? { project } : {}
      });
      return response;
    });
  }
  isDisposed() {
    return this.disposed;
  }
  ensureNotDisposed() {
    if (this.disposed) {
      throw new Error("Build orchestrator is disposed");
    }
  }
};
function toEmitOutput(response) {
  const outputFiles = /* @__PURE__ */ new Map();
  for (const { fileName, ...outputFile } of response.outputFiles) {
    outputFiles.set(fileName, outputFile);
  }
  return {
    emitSkipped: response.emitSkipped,
    diagnostics: response.diagnostics,
    outputFiles
  };
}
function encodeNumberLiteralValue(value) {
  if (value === Infinity)
    return "+Infinity";
  if (value === -Infinity)
    return "-Infinity";
  if (Number.isNaN(value))
    return "NaN";
  return value;
}
function isNodeLocation(location) {
  return !!location.kind;
}
var Checker = class _Checker {
  /** Get the original symbols underlying a synthetic, instantiated, or mapped property. */
  get getRootSymbols() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getRootSymbols", function(symbol) {
      const data = owner.client.apiRequest("getRootSymbols", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return data ? data.map((symbol2) => owner.objectRegistry.getOrCreateSymbol(symbol2)) : [];
    }, function* (symbol) {
      const data = yield* apiRequest("getRootSymbols", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return data ? data.map((symbol2) => owner.objectRegistry.getOrCreateSymbol(symbol2)) : [];
    });
  }
  /** Get inferred or explicit signature type arguments; empty when the signature has no instantiation. */
  get getTypeArgumentsForResolvedSignature() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTypeArgumentsForResolvedSignature", function(signature) {
      return signature.getTypeArguments();
    }, function* (signature) {
      return yield* signature.getTypeArguments.gen();
    });
  }
  /** Get the source type of an object/array assignment pattern, including nested patterns and for-of initializers. */
  get getTypeOfAssignmentPattern() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTypeOfAssignmentPattern", function(node) {
      const data = owner.client.apiRequest("getTypeOfAssignmentPattern", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return data ? owner.objectRegistry.getOrCreateType(data) : void 0;
    }, function* (node) {
      const data = yield* apiRequest("getTypeOfAssignmentPattern", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return data ? owner.objectRegistry.getOrCreateType(data) : void 0;
    });
  }
  /** Get the distinct constructor parameter and instance property symbols of a parameter property. */
  get getSymbolsOfParameterPropertyDeclaration() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getSymbolsOfParameterPropertyDeclaration", function(node) {
      const data = owner.client.apiRequest("getSymbolsOfParameterPropertyDeclaration", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return {
        parameter: owner.objectRegistry.getOrCreateSymbol(data.parameter),
        property: owner.objectRegistry.getOrCreateSymbol(data.property)
      };
    }, function* (node) {
      const data = yield* apiRequest("getSymbolsOfParameterPropertyDeclaration", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return {
        parameter: owner.objectRegistry.getOrCreateSymbol(data.parameter),
        property: owner.objectRegistry.getOrCreateSymbol(data.property)
      };
    });
  }
  /** Whether the named property exists and is accessible at this access location. */
  get isValidPropertyAccess() {
    const owner = this;
    return cacheGeneratorMethod(owner, "isValidPropertyAccess", function(node, propertyName) {
      return owner.client.apiRequest("isValidPropertyAccess", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node),
        propertyName
      });
    }, function* (node, propertyName) {
      return yield* apiRequest("isValidPropertyAccess", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node),
        propertyName
      });
    });
  }
  /** Whether a parameter may be omitted, including defaults and untyped IIFE parameters. */
  get isOptionalParameter() {
    const owner = this;
    return cacheGeneratorMethod(owner, "isOptionalParameter", function(node) {
      return owner.client.apiRequest("isOptionalParameter", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
    }, function* (node) {
      return yield* apiRequest("isOptionalParameter", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
    });
  }
  snapshotId;
  project;
  objectRegistry;
  wellKnownSymbols;
  wellKnownSignatures;
  get client() {
    return this.project.api.client;
  }
  /** @internal */
  static create(snapshotId, project, objectRegistry) {
    return new _Checker(snapshotId, project, objectRegistry);
  }
  constructor(snapshotId, project, objectRegistry) {
    this.snapshotId = snapshotId;
    this.project = project;
    this.objectRegistry = objectRegistry;
  }
  dispose() {
    this.objectRegistry.clear();
  }
  /** Get the merged symbol, or the original symbol if it has not been merged. */
  get getMergedSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getMergedSymbol", function(symbol) {
      const data = owner.client.apiRequest("getMergedSymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return owner.objectRegistry.getOrCreateSymbol(data);
    }, function* (symbol) {
      const data = yield* apiRequest("getMergedSymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return owner.objectRegistry.getOrCreateSymbol(data);
    });
  }
  /**
   * Get a node's merged symbol. For a declaration, prefer
   * {@link Checker.getSymbolOfDeclaration} for a non-nullable result.
   */
  get getSymbolOfNode() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getSymbolOfNode", function(node) {
      const data = owner.client.apiRequest("getSymbolOfNode", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    }, function* (node) {
      const data = yield* apiRequest("getSymbolOfNode", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    });
  }
  /** Get a declaration's merged symbol. */
  get getSymbolOfDeclaration() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getSymbolOfDeclaration", function(node) {
      const data = owner.client.apiRequest("getSymbolOfDeclarationForChecker", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return data && owner.objectRegistry.getOrCreateSymbol(data);
    }, function* (node) {
      const data = yield* apiRequest("getSymbolOfDeclarationForChecker", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return data && owner.objectRegistry.getOrCreateSymbol(data);
    });
  }
  /** Get a symbol's merged parent, if any. */
  get getParentOfSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getParentOfSymbol", function(symbol) {
      const data = owner.client.apiRequest("getParentOfSymbolForChecker", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    }, function* (symbol) {
      const data = yield* apiRequest("getParentOfSymbolForChecker", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    });
  }
  get getSymbolAtLocation() {
    const owner = this;
    function getSymbolAtLocation(nodeOrNodes) {
      if (Array.isArray(nodeOrNodes)) {
        const data2 = owner.client.apiRequest("getSymbolsAtLocations", {
          snapshot: owner.snapshotId,
          project: owner.project.handle,
          locations: nodeOrNodes.map((node) => getNodeRequestHandle(node))
        });
        return data2.map((d) => d ? owner.objectRegistry.getOrCreateSymbol(d) : void 0);
      }
      const data = owner.client.apiRequest("getSymbolAtLocation", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(nodeOrNodes)
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    }
    function* gen(nodeOrNodes) {
      if (Array.isArray(nodeOrNodes)) {
        const data2 = yield* apiRequest("getSymbolsAtLocations", {
          snapshot: owner.snapshotId,
          project: owner.project.handle,
          locations: nodeOrNodes.map((node) => getNodeRequestHandle(node))
        });
        return data2.map((d) => d ? owner.objectRegistry.getOrCreateSymbol(d) : void 0);
      }
      const data = yield* apiRequest("getSymbolAtLocation", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(nodeOrNodes)
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    }
    return cacheGeneratorMethod(owner, "getSymbolAtLocation", getSymbolAtLocation, gen);
  }
  get getSymbolAtPosition() {
    const owner = this;
    function getSymbolAtPosition(file, positionOrPositions) {
      if (typeof positionOrPositions === "number") {
        const data2 = owner.client.apiRequest("getSymbolAtPosition", {
          snapshot: owner.snapshotId,
          project: owner.project.handle,
          file,
          position: positionOrPositions
        });
        return data2 ? owner.objectRegistry.getOrCreateSymbol(data2) : void 0;
      }
      const data = owner.client.apiRequest("getSymbolsAtPositions", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        positions: positionOrPositions
      });
      return data.map((d) => d ? owner.objectRegistry.getOrCreateSymbol(d) : void 0);
    }
    function* gen(file, positionOrPositions) {
      if (typeof positionOrPositions === "number") {
        const data2 = yield* apiRequest("getSymbolAtPosition", {
          snapshot: owner.snapshotId,
          project: owner.project.handle,
          file,
          position: positionOrPositions
        });
        return data2 ? owner.objectRegistry.getOrCreateSymbol(data2) : void 0;
      }
      const data = yield* apiRequest("getSymbolsAtPositions", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        positions: positionOrPositions
      });
      return data.map((d) => d ? owner.objectRegistry.getOrCreateSymbol(d) : void 0);
    }
    return cacheGeneratorMethod(owner, "getSymbolAtPosition", getSymbolAtPosition, gen);
  }
  get getSymbolOfSourceFile() {
    const owner = this;
    function getSymbolOfSourceFile(fileOrFiles) {
      if (Array.isArray(fileOrFiles)) {
        const data2 = owner.client.apiRequest("getSymbolsOfSourceFiles", {
          snapshot: owner.snapshotId,
          project: owner.project.handle,
          files: fileOrFiles
        });
        return data2.map((d) => d ? owner.objectRegistry.getOrCreateSymbol(d) : void 0);
      }
      const data = owner.client.apiRequest("getSymbolOfSourceFile", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file: fileOrFiles
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    }
    function* gen(fileOrFiles) {
      if (Array.isArray(fileOrFiles)) {
        const data2 = yield* apiRequest("getSymbolsOfSourceFiles", {
          snapshot: owner.snapshotId,
          project: owner.project.handle,
          files: fileOrFiles
        });
        return data2.map((d) => d ? owner.objectRegistry.getOrCreateSymbol(d) : void 0);
      }
      const data = yield* apiRequest("getSymbolOfSourceFile", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file: fileOrFiles
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    }
    return cacheGeneratorMethod(owner, "getSymbolOfSourceFile", getSymbolOfSourceFile, gen);
  }
  /**
   * Get the type of a symbol. Always returns a type; for symbols whose type
   * cannot be determined the checker yields the error type (use
   * {@link Type.isErrorType} to detect it).
   */
  get getTypeOfSymbol() {
    const owner = this;
    function getTypeOfSymbol(symbolOrSymbols) {
      if (Array.isArray(symbolOrSymbols)) {
        const data2 = owner.client.apiRequest("getTypesOfSymbols", {
          snapshot: owner.snapshotId,
          project: owner.project.handle,
          symbols: symbolOrSymbols.map((symbol) => symbol.reference)
        });
        return data2.map((d) => owner.objectRegistry.getOrCreateType(d));
      }
      const data = owner.client.apiRequest("getTypeOfSymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbolOrSymbols.reference
      });
      return owner.objectRegistry.getOrCreateType(data);
    }
    function* gen(symbolOrSymbols) {
      if (Array.isArray(symbolOrSymbols)) {
        const data2 = yield* apiRequest("getTypesOfSymbols", {
          snapshot: owner.snapshotId,
          project: owner.project.handle,
          symbols: symbolOrSymbols.map((symbol) => symbol.reference)
        });
        return data2.map((d) => owner.objectRegistry.getOrCreateType(d));
      }
      const data = yield* apiRequest("getTypeOfSymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbolOrSymbols.reference
      });
      return owner.objectRegistry.getOrCreateType(data);
    }
    return cacheGeneratorMethod(owner, "getTypeOfSymbol", getTypeOfSymbol, gen);
  }
  /**
   * Get the declared type of a symbol. Always returns a type; for symbols whose
   * declared type cannot be determined the checker yields the error type (use
   * {@link Type.isErrorType} to detect it).
   */
  get getDeclaredTypeOfSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getDeclaredTypeOfSymbol", function(symbol) {
      const data = owner.client.apiRequest("getDeclaredTypeOfSymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return owner.objectRegistry.getOrCreateType(data);
    }, function* (symbol) {
      const data = yield* apiRequest("getDeclaredTypeOfSymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return owner.objectRegistry.getOrCreateType(data);
    });
  }
  /**
   * Get the type of a symbol, excluding the missing type when
   * `exactOptionalPropertyTypes: true` is set; for symbols whose
   * type cannot be determined the checker yields the error type
   * (use {@link Type.isErrorType} to detect it).
   */
  get getNonMissingTypeOfSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getNonMissingTypeOfSymbol", function(symbol) {
      const data = owner.client.apiRequest("getNonMissingTypeOfSymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return owner.objectRegistry.getOrCreateType(data);
    }, function* (symbol) {
      const data = yield* apiRequest("getNonMissingTypeOfSymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return owner.objectRegistry.getOrCreateType(data);
    });
  }
  get getReferencesToSymbolInFile() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getReferencesToSymbolInFile", function(file, symbol) {
      const data = owner.client.apiRequest("getReferencesToSymbolInFile", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        symbol: symbol.reference
      });
      return (data ?? []).map((h) => owner.objectRegistry.createNodeHandle(h));
    }, function* (file, symbol) {
      const data = yield* apiRequest("getReferencesToSymbolInFile", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        symbol: symbol.reference
      });
      return (data ?? []).map((h) => owner.objectRegistry.createNodeHandle(h));
    });
  }
  /**
   * Get the type at a node location. Always returns a type; for nodes whose
   * type cannot be determined the checker yields the error type (use
   * {@link Type.isErrorType} to detect it).
   */
  get getTypeAtLocation() {
    const owner = this;
    function getTypeAtLocation(nodeOrNodes) {
      if (Array.isArray(nodeOrNodes)) {
        const data2 = owner.client.apiRequest("getTypeAtLocations", {
          snapshot: owner.snapshotId,
          project: owner.project.handle,
          locations: nodeOrNodes.map((node) => getNodeRequestHandle(node))
        });
        return data2.map((d) => owner.objectRegistry.getOrCreateType(d));
      }
      const data = owner.client.apiRequest("getTypeAtLocation", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(nodeOrNodes)
      });
      return owner.objectRegistry.getOrCreateType(data);
    }
    function* gen(nodeOrNodes) {
      if (Array.isArray(nodeOrNodes)) {
        const data2 = yield* apiRequest("getTypeAtLocations", {
          snapshot: owner.snapshotId,
          project: owner.project.handle,
          locations: nodeOrNodes.map((node) => getNodeRequestHandle(node))
        });
        return data2.map((d) => owner.objectRegistry.getOrCreateType(d));
      }
      const data = yield* apiRequest("getTypeAtLocation", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(nodeOrNodes)
      });
      return owner.objectRegistry.getOrCreateType(data);
    }
    return cacheGeneratorMethod(owner, "getTypeAtLocation", getTypeAtLocation, gen);
  }
  get getSignaturesOfType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getSignaturesOfType", function(type, kind) {
      return kind === SignatureKind.Call ? type.getCallSignatures() : type.getConstructSignatures();
    }, function* (type, kind) {
      return kind === SignatureKind.Call ? yield* type.getCallSignatures.gen() : yield* type.getConstructSignatures.gen();
    });
  }
  /**
   * Get the resolved signature of a call-like expression. Always returns a
   * signature; when a call cannot be resolved the checker yields the unknown
   * signature (use {@link Checker.isUnknownSignature} to detect it).
   */
  get getResolvedSignature() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getResolvedSignature", function(node) {
      const data = owner.client.apiRequest("getResolvedSignature", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return owner.objectRegistry.getOrCreateSignature(data);
    }, function* (node) {
      const data = yield* apiRequest("getResolvedSignature", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return owner.objectRegistry.getOrCreateSignature(data);
    });
  }
  get getTypeAtPosition() {
    const owner = this;
    function getTypeAtPosition(file, positionOrPositions) {
      if (typeof positionOrPositions === "number") {
        const data2 = owner.client.apiRequest("getTypeAtPosition", {
          snapshot: owner.snapshotId,
          project: owner.project.handle,
          file,
          position: positionOrPositions
        });
        return data2 ? owner.objectRegistry.getOrCreateType(data2) : void 0;
      }
      const data = owner.client.apiRequest("getTypesAtPositions", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        positions: positionOrPositions
      });
      return data.map((d) => d ? owner.objectRegistry.getOrCreateType(d) : void 0);
    }
    function* gen(file, positionOrPositions) {
      if (typeof positionOrPositions === "number") {
        const data2 = yield* apiRequest("getTypeAtPosition", {
          snapshot: owner.snapshotId,
          project: owner.project.handle,
          file,
          position: positionOrPositions
        });
        return data2 ? owner.objectRegistry.getOrCreateType(data2) : void 0;
      }
      const data = yield* apiRequest("getTypesAtPositions", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        file,
        positions: positionOrPositions
      });
      return data.map((d) => d ? owner.objectRegistry.getOrCreateType(d) : void 0);
    }
    return cacheGeneratorMethod(owner, "getTypeAtPosition", getTypeAtPosition, gen);
  }
  get resolveName() {
    const owner = this;
    return cacheGeneratorMethod(owner, "resolveName", function(name, meaning, location, excludeGlobals) {
      const isNode = location && isNodeLocation(location);
      const data = owner.client.apiRequest("resolveName", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        name,
        meaning,
        location: isNode ? getNodeRequestHandle(location) : void 0,
        file: !isNode && location ? location.document : void 0,
        position: !isNode && location ? location.position : void 0,
        excludeGlobals
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    }, function* (name, meaning, location, excludeGlobals) {
      const isNode = location && isNodeLocation(location);
      const data = yield* apiRequest("resolveName", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        name,
        meaning,
        location: isNode ? getNodeRequestHandle(location) : void 0,
        file: !isNode && location ? location.document : void 0,
        position: !isNode && location ? location.position : void 0,
        excludeGlobals
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    });
  }
  /**
   * Returns all symbols with the given meaning that are visible at `location`.
   */
  get getSymbolsInScope() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getSymbolsInScope", function(location, meaning) {
      const isNode = isNodeLocation(location);
      const data = owner.client.apiRequest("getSymbolsInScope", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        meaning,
        location: isNode ? getNodeRequestHandle(location) : void 0,
        file: isNode ? void 0 : location.document,
        position: isNode ? void 0 : location.position
      });
      return data ? data.map((d) => owner.objectRegistry.getOrCreateSymbol(d)) : [];
    }, function* (location, meaning) {
      const isNode = isNodeLocation(location);
      const data = yield* apiRequest("getSymbolsInScope", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        meaning,
        location: isNode ? getNodeRequestHandle(location) : void 0,
        file: isNode ? void 0 : location.document,
        position: isNode ? void 0 : location.position
      });
      return data ? data.map((d) => owner.objectRegistry.getOrCreateSymbol(d)) : [];
    });
  }
  get getResolvedSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getResolvedSymbol", function(node) {
      const text = node.text;
      if (!text)
        return void 0;
      return owner.resolveName(text, SymbolFlags.Value | SymbolFlags.ExportValue, node);
    }, function* (node) {
      const text = node.text;
      if (!text)
        return void 0;
      return yield* owner.resolveName.gen(text, SymbolFlags.Value | SymbolFlags.ExportValue, node);
    });
  }
  get getContextualType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getContextualType", function(node) {
      const data = owner.client.apiRequest("getContextualType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return data ? owner.objectRegistry.getOrCreateType(data) : void 0;
    }, function* (node) {
      const data = yield* apiRequest("getContextualType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return data ? owner.objectRegistry.getOrCreateType(data) : void 0;
    });
  }
  get getContextualTypeForArgumentAtIndex() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getContextualTypeForArgumentAtIndex", function(node, argIndex) {
      const data = owner.client.apiRequest("getContextualTypeForArgument", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node),
        index: argIndex
      });
      return data ? owner.objectRegistry.getOrCreateType(data) : void 0;
    }, function* (node, argIndex) {
      const data = yield* apiRequest("getContextualTypeForArgument", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node),
        index: argIndex
      });
      return data ? owner.objectRegistry.getOrCreateType(data) : void 0;
    });
  }
  get getAwaitedType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getAwaitedType", function(type) {
      const data = owner.client.apiRequest("getAwaitedType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id
      });
      return data ? owner.objectRegistry.getOrCreateType(data) : void 0;
    }, function* (type) {
      const data = yield* apiRequest("getAwaitedType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id
      });
      return data ? owner.objectRegistry.getOrCreateType(data) : void 0;
    });
  }
  /** Get the base type of a literal type (e.g. `number` for `42`). Always returns a type. */
  get getBaseTypeOfLiteralType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getBaseTypeOfLiteralType", function(type) {
      const data = owner.client.apiRequest("getBaseTypeOfLiteralType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id
      });
      return owner.objectRegistry.getOrCreateType(data);
    }, function* (type) {
      const data = yield* apiRequest("getBaseTypeOfLiteralType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id
      });
      return owner.objectRegistry.getOrCreateType(data);
    });
  }
  /** Get the type with `null` and `undefined` removed. Always returns a type. */
  get getNonNullableType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getNonNullableType", function(type) {
      return type.getNonNullableType();
    }, function* (type) {
      return yield* type.getNonNullableType.gen();
    });
  }
  /**
   * Add `undefined` and/or `null` to a type, as indicated by `flags` (a combination of
   * {@link TypeFlags.Undefined} and {@link TypeFlags.Null}). Always returns a type.
   */
  get getNullableType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getNullableType", function(type, flags) {
      const data = owner.client.apiRequest("getNullableType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id,
        flags
      });
      return owner.objectRegistry.getOrCreateType(data);
    }, function* (type, flags) {
      const data = yield* apiRequest("getNullableType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id,
        flags
      });
      return owner.objectRegistry.getOrCreateType(data);
    });
  }
  /**
   * Get the type for a type node. Always returns a type; for type nodes whose
   * type cannot be determined the checker yields the error type (use
   * {@link Type.isErrorType} to detect it).
   */
  get getTypeFromTypeNode() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTypeFromTypeNode", function(node) {
      const data = owner.client.apiRequest("getTypeFromTypeNode", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return owner.objectRegistry.getOrCreateType(data);
    }, function* (node) {
      const data = yield* apiRequest("getTypeFromTypeNode", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return owner.objectRegistry.getOrCreateType(data);
    });
  }
  /** Get the widened type. Always returns a type. */
  get getWidenedType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getWidenedType", function(type) {
      const data = owner.client.apiRequest("getWidenedType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id
      });
      return owner.objectRegistry.getOrCreateType(data);
    }, function* (type) {
      const data = yield* apiRequest("getWidenedType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id
      });
      return owner.objectRegistry.getOrCreateType(data);
    });
  }
  /**
   * Get the type of the parameter at the given index in a signature. Always
   * returns a type; an out-of-range index yields the `any` type.
   */
  get getParameterType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getParameterType", function(signature, index) {
      const data = owner.client.apiRequest("getParameterType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        signature: signature.id,
        index
      });
      return owner.objectRegistry.getOrCreateType(data);
    }, function* (signature, index) {
      const data = yield* apiRequest("getParameterType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        signature: signature.id,
        index
      });
      return owner.objectRegistry.getOrCreateType(data);
    });
  }
  get isArrayLikeType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "isArrayLikeType", function(type) {
      return owner.client.apiRequest("isArrayLikeType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id
      });
    }, function* (type) {
      return yield* apiRequest("isArrayLikeType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id
      });
    });
  }
  get isTypeAssignableTo() {
    const owner = this;
    return cacheGeneratorMethod(owner, "isTypeAssignableTo", function(source, target) {
      return owner.client.apiRequest("isTypeAssignableTo", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        source: source.id,
        target: target.id
      });
    }, function* (source, target) {
      return yield* apiRequest("isTypeAssignableTo", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        source: source.id,
        target: target.id
      });
    });
  }
  get getShorthandAssignmentValueSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getShorthandAssignmentValueSymbol", function(node) {
      const data = owner.client.apiRequest("getShorthandAssignmentValueSymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    }, function* (node) {
      const data = yield* apiRequest("getShorthandAssignmentValueSymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    });
  }
  /**
   * Get the type of a symbol as narrowed at a specific location. Always returns
   * a type; for symbols whose type cannot be determined the checker yields the
   * error type (use {@link Type.isErrorType} to detect it).
   */
  get getTypeOfSymbolAtLocation() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTypeOfSymbolAtLocation", function(symbol, location) {
      const data = owner.client.apiRequest("getTypeOfSymbolAtLocation", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference,
        location: getNodeRequestHandle(location)
      });
      return owner.objectRegistry.getOrCreateType(data);
    }, function* (symbol, location) {
      const data = yield* apiRequest("getTypeOfSymbolAtLocation", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference,
        location: getNodeRequestHandle(location)
      });
      return owner.objectRegistry.getOrCreateType(data);
    });
  }
  get getIntrinsicType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getIntrinsicType", function(method) {
      const data = owner.client.apiRequest(method, {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
      return owner.objectRegistry.getOrCreateType(data);
    }, function* (method) {
      const data = yield* apiRequest(method, {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
      return owner.objectRegistry.getOrCreateType(data);
    });
  }
  get getAnyType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getAnyType", function() {
      return owner.getIntrinsicType("getAnyType");
    }, function* () {
      return yield* owner.getIntrinsicType.gen("getAnyType");
    });
  }
  get getStringType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getStringType", function() {
      return owner.getIntrinsicType("getStringType");
    }, function* () {
      return yield* owner.getIntrinsicType.gen("getStringType");
    });
  }
  get getNumberType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getNumberType", function() {
      return owner.getIntrinsicType("getNumberType");
    }, function* () {
      return yield* owner.getIntrinsicType.gen("getNumberType");
    });
  }
  get getBooleanType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getBooleanType", function() {
      return owner.getIntrinsicType("getBooleanType");
    }, function* () {
      return yield* owner.getIntrinsicType.gen("getBooleanType");
    });
  }
  get getVoidType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getVoidType", function() {
      return owner.getIntrinsicType("getVoidType");
    }, function* () {
      return yield* owner.getIntrinsicType.gen("getVoidType");
    });
  }
  get getUndefinedType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getUndefinedType", function() {
      return owner.getIntrinsicType("getUndefinedType");
    }, function* () {
      return yield* owner.getIntrinsicType.gen("getUndefinedType");
    });
  }
  get getNullType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getNullType", function() {
      return owner.getIntrinsicType("getNullType");
    }, function* () {
      return yield* owner.getIntrinsicType.gen("getNullType");
    });
  }
  get getNeverType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getNeverType", function() {
      return owner.getIntrinsicType("getNeverType");
    }, function* () {
      return yield* owner.getIntrinsicType.gen("getNeverType");
    });
  }
  get getUnknownType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getUnknownType", function() {
      return owner.getIntrinsicType("getUnknownType");
    }, function* () {
      return yield* owner.getIntrinsicType.gen("getUnknownType");
    });
  }
  get getBigIntType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getBigIntType", function() {
      return owner.getIntrinsicType("getBigIntType");
    }, function* () {
      return yield* owner.getIntrinsicType.gen("getBigIntType");
    });
  }
  get getESSymbolType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getESSymbolType", function() {
      return owner.getIntrinsicType("getESSymbolType");
    }, function* () {
      return yield* owner.getIntrinsicType.gen("getESSymbolType");
    });
  }
  get getNonPrimitiveType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getNonPrimitiveType", function() {
      return owner.getIntrinsicType("getNonPrimitiveType");
    }, function* () {
      return yield* owner.getIntrinsicType.gen("getNonPrimitiveType");
    });
  }
  get getFalseType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getFalseType", function() {
      return owner.getIntrinsicType("getFalseType");
    }, function* () {
      return yield* owner.getIntrinsicType.gen("getFalseType");
    });
  }
  get getTrueType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTrueType", function() {
      return owner.getIntrinsicType("getTrueType");
    }, function* () {
      return yield* owner.getIntrinsicType.gen("getTrueType");
    });
  }
  /** Get (or create) the singleton type for a string literal value. Always returns a type. */
  get getStringLiteralType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getStringLiteralType", function(value) {
      const data = owner.client.apiRequest("getStringLiteralType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        value
      });
      return owner.objectRegistry.getOrCreateType(data);
    }, function* (value) {
      const data = yield* apiRequest("getStringLiteralType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        value
      });
      return owner.objectRegistry.getOrCreateType(data);
    });
  }
  /** Get (or create) the singleton type for a numeric literal value. Always returns a type. */
  get getNumberLiteralType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getNumberLiteralType", function(value) {
      const data = owner.client.apiRequest("getNumberLiteralType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        value: encodeNumberLiteralValue(value)
      });
      return owner.objectRegistry.getOrCreateType(data);
    }, function* (value) {
      const data = yield* apiRequest("getNumberLiteralType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        value: encodeNumberLiteralValue(value)
      });
      return owner.objectRegistry.getOrCreateType(data);
    });
  }
  /** Get (or create) the singleton type for a bigint literal value. Always returns a type. */
  get getBigIntLiteralType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getBigIntLiteralType", function(value) {
      const negative = value < 0n;
      const absValue = negative ? -value : value;
      const base10Value = absValue === 0n ? "" : absValue.toString();
      const data = owner.client.apiRequest("getBigIntLiteralType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        negative,
        base10Value
      });
      return owner.objectRegistry.getOrCreateType(data);
    }, function* (value) {
      const negative = value < 0n;
      const absValue = negative ? -value : value;
      const base10Value = absValue === 0n ? "" : absValue.toString();
      const data = yield* apiRequest("getBigIntLiteralType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        negative,
        base10Value
      });
      return owner.objectRegistry.getOrCreateType(data);
    });
  }
  get getJsxIntrinsicTagNamesAt() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getJsxIntrinsicTagNamesAt", function(location) {
      const data = owner.client.apiRequest("getJsxIntrinsicTagNamesAt", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(location)
      });
      return data ? data.map((d) => owner.objectRegistry.getOrCreateSymbol(d)) : [];
    }, function* (location) {
      const data = yield* apiRequest("getJsxIntrinsicTagNamesAt", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(location)
      });
      return data ? data.map((d) => owner.objectRegistry.getOrCreateSymbol(d)) : [];
    });
  }
  /**
   * Look up a private identifier (e.g. `"#foo"`, including the leading `#`) lexically in scope
   * at `location`, and if found, return the corresponding property of `type`.
   */
  get getPrivateIdentifierPropertyOfType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getPrivateIdentifierPropertyOfType", function(type, name, location) {
      const data = owner.client.apiRequest("getPrivateIdentifierPropertyOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id,
        name,
        location: getNodeRequestHandle(location)
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    }, function* (type, name, location) {
      const data = yield* apiRequest("getPrivateIdentifierPropertyOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id,
        name,
        location: getNodeRequestHandle(location)
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    });
  }
  get typeToTypeNode() {
    const owner = this;
    return cacheGeneratorMethod(owner, "typeToTypeNode", function(type, enclosingDeclaration, flags) {
      const binaryData = owner.client.apiRequestBinary("typeToTypeNode", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      });
      if (!binaryData)
        return void 0;
      return decodeNode(binaryData);
    }, function* (type, enclosingDeclaration, flags) {
      const binaryData = sourceFileResponseToUint8Array(yield* apiRequest("typeToTypeNode", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      }));
      if (!binaryData)
        return void 0;
      return decodeNode(binaryData);
    });
  }
  get signatureToSignatureDeclaration() {
    const owner = this;
    return cacheGeneratorMethod(owner, "signatureToSignatureDeclaration", function(signature, kind, enclosingDeclaration, flags) {
      const binaryData = owner.client.apiRequestBinary("signatureToSignatureDeclaration", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        signature: signature.id,
        kind,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      });
      if (!binaryData)
        return void 0;
      return decodeNode(binaryData);
    }, function* (signature, kind, enclosingDeclaration, flags) {
      const binaryData = sourceFileResponseToUint8Array(yield* apiRequest("signatureToSignatureDeclaration", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        signature: signature.id,
        kind,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      }));
      if (!binaryData)
        return void 0;
      return decodeNode(binaryData);
    });
  }
  get symbolToEntityName() {
    const owner = this;
    return cacheGeneratorMethod(owner, "symbolToEntityName", function(symbol, meaning, enclosingDeclaration, flags) {
      const binaryData = owner.client.apiRequestBinary("symbolToEntityName", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference,
        meaning,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      });
      if (!binaryData)
        return void 0;
      return decodeNode(binaryData);
    }, function* (symbol, meaning, enclosingDeclaration, flags) {
      const binaryData = sourceFileResponseToUint8Array(yield* apiRequest("symbolToEntityName", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference,
        meaning,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      }));
      if (!binaryData)
        return void 0;
      return decodeNode(binaryData);
    });
  }
  get symbolToExpression() {
    const owner = this;
    return cacheGeneratorMethod(owner, "symbolToExpression", function(symbol, meaning, enclosingDeclaration, flags) {
      const binaryData = owner.client.apiRequestBinary("symbolToExpression", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference,
        meaning,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      });
      if (!binaryData)
        return void 0;
      return decodeNode(binaryData);
    }, function* (symbol, meaning, enclosingDeclaration, flags) {
      const binaryData = sourceFileResponseToUint8Array(yield* apiRequest("symbolToExpression", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference,
        meaning,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      }));
      if (!binaryData)
        return void 0;
      return decodeNode(binaryData);
    });
  }
  get symbolToParameterDeclaration() {
    const owner = this;
    return cacheGeneratorMethod(owner, "symbolToParameterDeclaration", function(symbol, enclosingDeclaration, flags) {
      const binaryData = owner.client.apiRequestBinary("symbolToParameterDeclaration", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      });
      if (!binaryData)
        return void 0;
      return decodeNode(binaryData);
    }, function* (symbol, enclosingDeclaration, flags) {
      const binaryData = sourceFileResponseToUint8Array(yield* apiRequest("symbolToParameterDeclaration", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      }));
      if (!binaryData)
        return void 0;
      return decodeNode(binaryData);
    });
  }
  get symbolToTypeParameterDeclarations() {
    const owner = this;
    return cacheGeneratorMethod(owner, "symbolToTypeParameterDeclarations", function(symbol, enclosingDeclaration, flags) {
      const data = owner.client.apiRequest("symbolToTypeParameterDeclarations", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      });
      return data?.length ? data.map((node) => decodeNode(sourceFileResponseToUint8Array(node))) : void 0;
    }, function* (symbol, enclosingDeclaration, flags) {
      const data = yield* apiRequest("symbolToTypeParameterDeclarations", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      });
      return data?.length ? data.map((node) => decodeNode(sourceFileResponseToUint8Array(node))) : void 0;
    });
  }
  get typeParameterToDeclaration() {
    const owner = this;
    return cacheGeneratorMethod(owner, "typeParameterToDeclaration", function(parameter, enclosingDeclaration, flags) {
      const binaryData = owner.client.apiRequestBinary("typeParameterToDeclaration", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: parameter.id,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      });
      if (!binaryData)
        return void 0;
      return decodeNode(binaryData);
    }, function* (parameter, enclosingDeclaration, flags) {
      const binaryData = sourceFileResponseToUint8Array(yield* apiRequest("typeParameterToDeclaration", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: parameter.id,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      }));
      if (!binaryData)
        return void 0;
      return decodeNode(binaryData);
    });
  }
  get indexInfoToIndexSignatureDeclaration() {
    const owner = this;
    return cacheGeneratorMethod(owner, "indexInfoToIndexSignatureDeclaration", function(info, enclosingDeclaration, flags) {
      const declaration = info.declaration ? info.declaration.resolve(owner.project) : void 0;
      const binaryData = owner.client.apiRequestBinary("indexInfoToIndexSignatureDeclaration", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        keyType: info.keyType.id,
        valueType: info.valueType.id,
        isReadonly: info.isReadonly,
        declaration: declaration ? getNodeRequestHandle(declaration) : void 0,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      });
      if (!binaryData)
        return void 0;
      return decodeNode(binaryData);
    }, function* (info, enclosingDeclaration, flags) {
      const declaration = info.declaration ? yield* info.declaration.resolve.gen(owner.project) : void 0;
      const binaryData = sourceFileResponseToUint8Array(yield* apiRequest("indexInfoToIndexSignatureDeclaration", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        keyType: info.keyType.id,
        valueType: info.valueType.id,
        isReadonly: info.isReadonly,
        declaration: declaration ? getNodeRequestHandle(declaration) : void 0,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      }));
      if (!binaryData)
        return void 0;
      return decodeNode(binaryData);
    });
  }
  get typePredicateToString() {
    const owner = this;
    return cacheGeneratorMethod(owner, "typePredicateToString", function(predicate, enclosingDeclaration, flags) {
      return owner.client.apiRequest("typePredicateToString", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        kind: predicate.kind,
        parameterName: predicate.parameterName,
        parameterIndex: predicate.parameterIndex,
        type: predicate.type?.id,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      });
    }, function* (predicate, enclosingDeclaration, flags) {
      return yield* apiRequest("typePredicateToString", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        kind: predicate.kind,
        parameterName: predicate.parameterName,
        parameterIndex: predicate.parameterIndex,
        type: predicate.type?.id,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      });
    });
  }
  /** Formats a call or construct signature, using the signature's own kind. */
  get signatureToString() {
    const owner = this;
    return cacheGeneratorMethod(owner, "signatureToString", function(signature, enclosingDeclaration, flags) {
      return owner.client.apiRequest("signatureToString", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        signature: signature.id,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      });
    }, function* (signature, enclosingDeclaration, flags) {
      return yield* apiRequest("signatureToString", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        signature: signature.id,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      });
    });
  }
  /** Formats a symbol, optionally qualifying its name relative to an enclosing declaration. */
  get symbolToString() {
    const owner = this;
    return cacheGeneratorMethod(owner, "symbolToString", function(symbol, enclosingDeclaration, meaning, flags) {
      return owner.client.apiRequest("symbolToString", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        meaning,
        flags
      });
    }, function* (symbol, enclosingDeclaration, meaning, flags) {
      return yield* apiRequest("symbolToString", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        meaning,
        flags
      });
    });
  }
  get typeToString() {
    const owner = this;
    return cacheGeneratorMethod(owner, "typeToString", function(type, enclosingDeclaration, flags) {
      const result = owner.client.apiRequest("typeToString", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      });
      if (typeof result !== "string")
        throw new TypeError("typeToString returned a non-string result");
      return result;
    }, function* (type, enclosingDeclaration, flags) {
      const result = yield* apiRequest("typeToString", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id,
        location: enclosingDeclaration ? getNodeRequestHandle(enclosingDeclaration) : void 0,
        flags
      });
      if (typeof result !== "string")
        throw new TypeError("typeToString returned a non-string result");
      return result;
    });
  }
  get isContextSensitive() {
    const owner = this;
    return cacheGeneratorMethod(owner, "isContextSensitive", function(node) {
      return owner.client.apiRequest("isContextSensitive", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
    }, function* (node) {
      return yield* apiRequest("isContextSensitive", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
    });
  }
  get isArrayType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "isArrayType", function(type) {
      return owner.client.apiRequest("isArrayType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id
      });
    }, function* (type) {
      return yield* apiRequest("isArrayType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id
      });
    });
  }
  get isTupleType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "isTupleType", function(type) {
      return type.isTupleType();
    }, function* (type) {
      return type.isTupleType();
    });
  }
  get isTupleTypeTarget() {
    const owner = this;
    return cacheGeneratorMethod(owner, "isTupleTypeTarget", function(type) {
      return type.isTupleTypeTarget();
    }, function* (type) {
      return type.isTupleTypeTarget();
    });
  }
  /**
   * The following symbols are considered read-only:
   * - Properties with a `readonly` modifier
   * - Variables declared with `const`
   * - Get accessors without matching set accessors
   * - Enum members
   * - `Object.defineProperty` assignments with `writable: false` or no setter
   * - Unions and intersections of the above
   */
  get isReadonlySymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "isReadonlySymbol", function(symbol) {
      return owner.client.apiRequest("isReadonlySymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
    }, function* (symbol) {
      return yield* apiRequest("isReadonlySymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
    });
  }
  /**
   * Returns `true` if the function-like declaration is the implementation
   * signature of a set of overloads (i.e. it has a body and is not a
   * get/set accessor).
   */
  get isImplementationOfOverload() {
    const owner = this;
    return cacheGeneratorMethod(owner, "isImplementationOfOverload", function(node) {
      return owner.client.apiRequest("isImplementationOfOverload", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
    }, function* (node) {
      return yield* apiRequest("isImplementationOfOverload", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
    });
  }
  /**
   * Get the property symbol corresponding to an identifier in a destructuring
   * assignment or `for..of` statement, e.g. `a` in `({ property1: a } = obj)`.
   */
  get getPropertySymbolOfDestructuringAssignment() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getPropertySymbolOfDestructuringAssignment", function(location) {
      const data = owner.client.apiRequest("getPropertySymbolOfDestructuringAssignment", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(location)
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    }, function* (location) {
      const data = yield* apiRequest("getPropertySymbolOfDestructuringAssignment", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(location)
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    });
  }
  /** Get all ambient modules declared in the program (e.g. `declare module "foo" { ... }`). */
  get getAmbientModules() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getAmbientModules", function() {
      const data = owner.client.apiRequest("getAmbientModules", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
      return data ? data.map((d) => owner.objectRegistry.getOrCreateSymbol(d)) : [];
    }, function* () {
      const data = yield* apiRequest("getAmbientModules", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
      return data ? data.map((d) => owner.objectRegistry.getOrCreateSymbol(d)) : [];
    });
  }
  /** Get the return type of a signature. Always returns a type. */
  get getReturnTypeOfSignature() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getReturnTypeOfSignature", function(signature) {
      return signature.getReturnType();
    }, function* (signature) {
      return yield* signature.getReturnType.gen();
    });
  }
  /**
   * Get the rest type of a signature. Always returns a type; a signature with
   * no rest parameter yields the `any` type.
   */
  get getRestTypeOfSignature() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getRestTypeOfSignature", function(signature) {
      const data = owner.client.apiRequest("getRestTypeOfSignature", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        signature: signature.id
      });
      return owner.objectRegistry.getOrCreateType(data);
    }, function* (signature) {
      const data = yield* apiRequest("getRestTypeOfSignature", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        signature: signature.id
      });
      return owner.objectRegistry.getOrCreateType(data);
    });
  }
  get getTypePredicateOfSignature() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTypePredicateOfSignature", function(signature) {
      const data = owner.client.apiRequest("getTypePredicateOfSignature", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        signature: signature.id
      });
      if (!data)
        return void 0;
      return {
        kind: data.kind,
        parameterIndex: data.parameterIndex,
        parameterName: data.parameterName,
        type: data.type ? owner.objectRegistry.getOrCreateType(data.type) : void 0
      };
    }, function* (signature) {
      const data = yield* apiRequest("getTypePredicateOfSignature", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        signature: signature.id
      });
      if (!data)
        return void 0;
      return {
        kind: data.kind,
        parameterIndex: data.parameterIndex,
        parameterName: data.parameterName,
        type: data.type ? owner.objectRegistry.getOrCreateType(data.type) : void 0
      };
    });
  }
  /**
   * Get the base types of a class or interface type. A type with no base types
   * yields an empty array.
   */
  get getBaseTypes() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getBaseTypes", function(type) {
      return type.getBaseTypes() ?? [];
    }, function* (type) {
      return (yield* type.getBaseTypes.gen()) ?? [];
    });
  }
  /** Get the apparent type of a type. Always returns a type. */
  get getApparentType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getApparentType", function(type) {
      return type.getApparentType();
    }, function* (type) {
      return yield* type.getApparentType.gen();
    });
  }
  /** Get the reduced type of a type. Always returns a type. */
  get getReducedType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getReducedType", function(type) {
      return type.getReducedType();
    }, function* (type) {
      return yield* type.getReducedType.gen();
    });
  }
  get getPropertiesOfType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getPropertiesOfType", function(type) {
      return type.getProperties();
    }, function* (type) {
      return yield* type.getProperties.gen();
    });
  }
  get getIndexInfosOfType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getIndexInfosOfType", function(type) {
      return type.getIndexInfos();
    }, function* (type) {
      return yield* type.getIndexInfos.gen();
    });
  }
  get getIndexInfoOfType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getIndexInfoOfType", function(type, kind) {
      const data = owner.client.apiRequest("getIndexInfoOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id,
        kind
      });
      return data ? {
        keyType: owner.objectRegistry.getOrCreateType(data.keyType),
        valueType: owner.objectRegistry.getOrCreateType(data.valueType),
        isReadonly: data.isReadonly ?? false,
        declaration: data.declaration ? owner.objectRegistry.createNodeHandle(data.declaration) : void 0
      } : void 0;
    }, function* (type, kind) {
      const data = yield* apiRequest("getIndexInfoOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id,
        kind
      });
      return data ? {
        keyType: owner.objectRegistry.getOrCreateType(data.keyType),
        valueType: owner.objectRegistry.getOrCreateType(data.valueType),
        isReadonly: data.isReadonly ?? false,
        declaration: data.declaration ? owner.objectRegistry.createNodeHandle(data.declaration) : void 0
      } : void 0;
    });
  }
  get getIndexTypeOfType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getIndexTypeOfType", function(type, kind) {
      return kind === IndexKind.String ? type.getStringIndexType() : type.getNumberIndexType();
    }, function* (type, kind) {
      return kind === IndexKind.String ? yield* type.getStringIndexType.gen() : yield* type.getNumberIndexType.gen();
    });
  }
  get getTypeOfPropertyOfType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTypeOfPropertyOfType", function(type, propertyName) {
      const data = owner.client.apiRequest("getTypeOfPropertyOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id,
        name: propertyName
      });
      return data ? owner.objectRegistry.getOrCreateType(data) : void 0;
    }, function* (type, propertyName) {
      const data = yield* apiRequest("getTypeOfPropertyOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id,
        name: propertyName
      });
      return data ? owner.objectRegistry.getOrCreateType(data) : void 0;
    });
  }
  /**
   * Get the constraint of a type parameter (the `T` in `<U extends T>`), or
   * undefined if it has none.
   */
  get getConstraintOfTypeParameter() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getConstraintOfTypeParameter", function(type) {
      return type.getConstraint();
    }, function* (type) {
      return yield* type.getConstraint.gen();
    });
  }
  get getDefaultFromTypeParameter() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getDefaultFromTypeParameter", function(type) {
      return type.getDefault();
    }, function* (type) {
      return yield* type.getDefault.gen();
    });
  }
  get getBaseConstraintOfType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getBaseConstraintOfType", function(type) {
      const data = owner.client.apiRequest("getBaseConstraintOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id
      });
      return data ? owner.objectRegistry.getOrCreateType(data) : void 0;
    }, function* (type) {
      const data = yield* apiRequest("getBaseConstraintOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id
      });
      return data ? owner.objectRegistry.getOrCreateType(data) : void 0;
    });
  }
  get getPropertyOfType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getPropertyOfType", function(type, name) {
      const data = owner.client.apiRequest("getPropertyOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id,
        name
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    }, function* (type, name) {
      const data = yield* apiRequest("getPropertyOfType", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id,
        name
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    });
  }
  get getConstantValue() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getConstantValue", function(node) {
      const data = owner.client.apiRequest("getConstantValue", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      if (!data || typeof data.value !== "string" && typeof data.value !== "number") {
        return void 0;
      }
      if (data.isNumber && typeof data.value === "string") {
        if (data.value === "+Infinity") {
          return Infinity;
        } else if (data.value === "-Infinity") {
          return -Infinity;
        }
        return NaN;
      }
      return data.value;
    }, function* (node) {
      const data = yield* apiRequest("getConstantValue", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      if (!data || typeof data.value !== "string" && typeof data.value !== "number") {
        return void 0;
      }
      if (data.isNumber && typeof data.value === "string") {
        if (data.value === "+Infinity") {
          return Infinity;
        } else if (data.value === "-Infinity") {
          return -Infinity;
        }
        return NaN;
      }
      return data.value;
    });
  }
  /** Get the signature of a function-like declaration. Always returns a signature. */
  get getSignatureFromDeclaration() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getSignatureFromDeclaration", function(node) {
      const data = owner.client.apiRequest("getSignatureFromDeclaration", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return owner.objectRegistry.getOrCreateSignature(data);
    }, function* (node) {
      const data = yield* apiRequest("getSignatureFromDeclaration", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return owner.objectRegistry.getOrCreateSignature(data);
    });
  }
  get getExportSpecifierLocalTargetSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getExportSpecifierLocalTargetSymbol", function(node) {
      const data = owner.client.apiRequest("getExportSpecifierLocalTargetSymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    }, function* (node) {
      const data = yield* apiRequest("getExportSpecifierLocalTargetSymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        location: getNodeRequestHandle(node)
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    });
  }
  /**
   * Follow all aliases to get the original symbol. Always returns a symbol; for
   * an unresolved alias the checker yields the unknown symbol (use
   * {@link Checker.isUnknownSymbol} to detect it).
   */
  get getAliasedSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getAliasedSymbol", function(symbol) {
      const data = owner.client.apiRequest("getAliasedSymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return owner.objectRegistry.getOrCreateSymbol(data);
    }, function* (symbol) {
      const data = yield* apiRequest("getAliasedSymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return owner.objectRegistry.getOrCreateSymbol(data);
    });
  }
  /**
   * Get the fully qualified name of a symbol, walking up its parent chain
   * (e.g. `"/path/to/module".Namespace.Name`).
   */
  get getFullyQualifiedName() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getFullyQualifiedName", function(symbol) {
      return owner.client.apiRequest("getFullyQualifiedName", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
    }, function* (symbol) {
      return yield* apiRequest("getFullyQualifiedName", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
    });
  }
  get getImmediateAliasedSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getImmediateAliasedSymbol", function(symbol) {
      const data = owner.client.apiRequest("getImmediateAliasedSymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    }, function* (symbol) {
      const data = yield* apiRequest("getImmediateAliasedSymbol", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    });
  }
  /**
   * Get the target symbol if instantiated, or the provided symbol otherwise.
   */
  get getTargetSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTargetSymbol", function(symbol) {
      if (symbol.checkFlags & CheckFlags.Instantiated) {
        const data = owner.client.apiRequest("getTargetSymbol", {
          snapshot: owner.snapshotId,
          project: owner.project.handle,
          symbol: symbol.reference
        });
        return owner.objectRegistry.getOrCreateSymbol(data);
      }
      return symbol;
    }, function* (symbol) {
      if (symbol.checkFlags & CheckFlags.Instantiated) {
        const data = yield* apiRequest("getTargetSymbol", {
          snapshot: owner.snapshotId,
          project: owner.project.handle,
          symbol: symbol.reference
        });
        return owner.objectRegistry.getOrCreateSymbol(data);
      }
      return symbol;
    });
  }
  get getExportSymbolOfSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getExportSymbolOfSymbol", function(symbol) {
      const data = owner.client.apiRequest("getExportSymbolOfSymbolForChecker", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return owner.objectRegistry.getOrCreateSymbol(data);
    }, function* (symbol) {
      const data = yield* apiRequest("getExportSymbolOfSymbolForChecker", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return owner.objectRegistry.getOrCreateSymbol(data);
    });
  }
  /**
   * Fetch (once, then cache) the handle ids of the per-checker singleton
   * symbols (unknown, undefined, arguments). These ids are stable for the life
   * of the project's checker, so identity checks against them are local after
   * the first call.
   */
  get getWellKnownSymbols() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getWellKnownSymbols", function() {
      return owner.wellKnownSymbols ??= owner.client.apiRequest("getWellKnownSymbols", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
    }, function* () {
      return owner.wellKnownSymbols ??= yield* apiRequest("getWellKnownSymbols", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
    });
  }
  /**
   * Returns `true` if the symbol is the checker's "unknown" symbol (e.g. the
   * result of {@link Checker.getAliasedSymbol} on an unresolved alias).
   */
  get isUnknownSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "isUnknownSymbol", function(symbol) {
      return symbol.id === owner.getWellKnownSymbols().unknown;
    }, function* (symbol) {
      return symbol.id === (yield* owner.getWellKnownSymbols.gen()).unknown;
    });
  }
  /**
   * Returns `true` if the symbol is the checker's "undefined" symbol.
   */
  get isUndefinedSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "isUndefinedSymbol", function(symbol) {
      return symbol.id === owner.getWellKnownSymbols().undefined;
    }, function* (symbol) {
      return symbol.id === (yield* owner.getWellKnownSymbols.gen()).undefined;
    });
  }
  /**
   * Returns `true` if the symbol is the checker's "arguments" symbol.
   */
  get isArgumentsSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "isArgumentsSymbol", function(symbol) {
      return symbol.id === owner.getWellKnownSymbols().arguments;
    }, function* (symbol) {
      return symbol.id === (yield* owner.getWellKnownSymbols.gen()).arguments;
    });
  }
  /**
   * Fetch (once, then cache) the handle id of the per-checker unknown
   * signature. This id is stable for the life of the project's checker, so
   * identity checks against it are local after the first call.
   */
  get getWellKnownSignatures() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getWellKnownSignatures", function() {
      return owner.wellKnownSignatures ??= owner.client.apiRequest("getWellKnownSignatures", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
    }, function* () {
      return owner.wellKnownSignatures ??= yield* apiRequest("getWellKnownSignatures", {
        snapshot: owner.snapshotId,
        project: owner.project.handle
      });
    });
  }
  /**
   * Returns `true` if the signature is the checker's "unknown" signature (e.g.
   * the result of {@link Checker.getResolvedSignature} on a call that cannot be
   * resolved).
   */
  get isUnknownSignature() {
    const owner = this;
    return cacheGeneratorMethod(owner, "isUnknownSignature", function(signature) {
      return signature.id === owner.getWellKnownSignatures().unknown;
    }, function* (signature) {
      return signature.id === (yield* owner.getWellKnownSignatures.gen()).unknown;
    });
  }
  get getExportsOfModule() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getExportsOfModule", function(symbol) {
      const data = owner.client.apiRequest("getExportsOfModule", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return data ? data.map((d) => owner.objectRegistry.getOrCreateSymbol(d)) : [];
    }, function* (symbol) {
      const data = yield* apiRequest("getExportsOfModule", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return data ? data.map((d) => owner.objectRegistry.getOrCreateSymbol(d)) : [];
    });
  }
  get getMemberInModuleExports() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getMemberInModuleExports", function(symbol, name) {
      const data = owner.client.apiRequest("getMemberInModuleExports", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference,
        name
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    }, function* (symbol, name) {
      const data = yield* apiRequest("getMemberInModuleExports", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference,
        name
      });
      return data ? owner.objectRegistry.getOrCreateSymbol(data) : void 0;
    });
  }
  get getJsDocTagsOfSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getJsDocTagsOfSymbol", function(symbol) {
      const data = owner.client.apiRequest("getJsDocTags", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return data ?? [];
    }, function* (symbol) {
      const data = yield* apiRequest("getJsDocTags", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
      return data ?? [];
    });
  }
  get getDocumentationCommentOfSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getDocumentationCommentOfSymbol", function(symbol) {
      return owner.client.apiRequest("getDocumentationComment", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
    }, function* (symbol) {
      return yield* apiRequest("getDocumentationComment", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        symbol: symbol.reference
      });
    });
  }
  /**
   * Get the type arguments of a type reference (e.g. the `string` in `Array<string>`).
   */
  get getTypeArguments() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTypeArguments", function(type) {
      const data = owner.client.apiRequest("getTypeArguments", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id
      });
      return data ? data.map((d) => owner.objectRegistry.getOrCreateType(d)) : [];
    }, function* (type) {
      const data = yield* apiRequest("getTypeArguments", {
        snapshot: owner.snapshotId,
        project: owner.project.handle,
        type: type.id
      });
      return data ? data.map((d) => owner.objectRegistry.getOrCreateType(d)) : [];
    });
  }
};
var Printer = class _Printer {
  client;
  /** @internal */
  static create(client) {
    return new _Printer(client);
  }
  constructor(client) {
    this.client = client;
  }
  get printNode() {
    const owner = this;
    return cacheGeneratorMethod(owner, "printNode", function(node, options = {}) {
      return owner.client.apiRequest("printNode", {
        ...encodePrintNode(node, options.emitContext),
        preserveSourceNewlines: options.preserveSourceNewlines,
        neverAsciiEscape: options.neverAsciiEscape,
        terminateUnterminatedLiterals: options.terminateUnterminatedLiterals
      });
    }, function* (node, options = {}) {
      return yield* apiRequest("printNode", {
        ...encodePrintNode(node, options.emitContext),
        preserveSourceNewlines: options.preserveSourceNewlines,
        neverAsciiEscape: options.neverAsciiEscape,
        terminateUnterminatedLiterals: options.terminateUnterminatedLiterals
      });
    });
  }
  get printFile() {
    const owner = this;
    return cacheGeneratorMethod(owner, "printFile", function(sourceFile, options = {}) {
      return owner.printNode(sourceFile, options);
    }, function* (sourceFile, options = {}) {
      return yield* owner.printNode.gen(sourceFile, options);
    });
  }
  createEmitContext() {
    return createEmitContext();
  }
};
var NodeHandle = class _NodeHandle {
  /**
   * The project where this handle was first materialized, used as the default for {@link resolve}.
   * Node handles are only meaningful within a project's program, so the producing project
   * is remembered so callers don't have to pass it explicitly.
   */
  canonicalProject;
  /** The owning source file of a file-owned symbol's declaration. */
  fileOwner;
  index;
  kind;
  /** Identity of the exact parsed source file, shared across programs that reuse that AST. */
  sourceFileId;
  /** Retrieval metadata; never used to substitute a different source-file AST. */
  path;
  /** @internal */
  static create(handle, canonicalProject, fileOwner) {
    return new _NodeHandle(handle, canonicalProject, fileOwner);
  }
  constructor(handle, canonicalProject, fileOwner) {
    const parsed = parseNodeHandleFromCompiler(handle);
    this.index = parsed.index;
    this.kind = parsed.kind;
    this.sourceFileId = parsed.sourceFileId;
    this.path = parsed.path;
    this.canonicalProject = canonicalProject;
    this.fileOwner = fileOwner;
  }
  /**
   * Resolve this handle to the actual AST node by fetching the source file from a project
   * and looking up the node by index. If no project is passed, the project that produced
   * the handle is used. Declarations of file-owned symbols identify an exact source file and
   * resolve through it, independently of any project. A different AST at the
   * same path is never substituted.
   */
  get resolve() {
    const owner = this;
    return cacheGeneratorMethod(owner, "resolve", function(project = owner.canonicalProject) {
      if (owner.fileOwner) {
        const sourceFile2 = owner.fileOwner.record.file ?? owner.fetchOwnerFile(owner.fileOwner);
        return owner.resolveInFile(sourceFile2);
      }
      if (!project)
        throw new Error(`Node handle for source file '${owner.sourceFileId}' has no project context`);
      const sourceFile = project.program.getSourceFileByPath(owner.path);
      if (!sourceFile) {
        throw new Error("Node handle source file is not part of the requested program");
      }
      return owner.resolveInFile(sourceFile);
    }, function* (project = owner.canonicalProject) {
      if (owner.fileOwner) {
        const sourceFile2 = owner.fileOwner.record.file ?? (yield* owner.fetchOwnerFile.gen(owner.fileOwner));
        return owner.resolveInFile(sourceFile2);
      }
      if (!project)
        throw new Error(`Node handle for source file '${owner.sourceFileId}' has no project context`);
      const sourceFile = yield* project.program.getSourceFileByPath.gen(owner.path);
      if (!sourceFile) {
        throw new Error("Node handle source file is not part of the requested program");
      }
      return owner.resolveInFile(sourceFile);
    });
  }
  resolveInFile(sourceFile) {
    if (sourceFile.nodeId !== this.sourceFileId) {
      throw new Error(`Node handle source file is not part of the requested program`);
    }
    const node = sourceFile.getOrCreateNodeAtIndex(this.index);
    if (!node || node.kind !== this.kind) {
      throw new Error("Node handle does not identify a node of the expected kind");
    }
    return node;
  }
  get fetchOwnerFile() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchOwnerFile", function(fileOwner) {
      const data = fileOwner.api.client.apiRequestBinary("getCachedSourceFile", { file: fileOwner.record.descriptor });
      if (!data)
        throw new Error(`Source file '${fileOwner.record.descriptor.fileName}' is not available`);
      return fileOwner.api.sourceFileCache.attachFile(fileOwner.record, new RemoteSourceFile(data, new Wtf8Decoder(), fileOwner.api.client.getTimingCollector(), fileOwner.api));
    }, function* (fileOwner) {
      const data = sourceFileResponseToUint8Array(yield* apiRequest("getCachedSourceFile", { file: fileOwner.record.descriptor }));
      if (!data)
        throw new Error(`Source file '${fileOwner.record.descriptor.fileName}' is not available`);
      return fileOwner.api.sourceFileCache.attachFile(fileOwner.record, new RemoteSourceFile(data, new Wtf8Decoder(), fileOwner.api.client.getTimingCollector(), fileOwner.api));
    });
  }
};
var Symbol2 = class _Symbol {
  storage;
  get id() {
    return this.reference.id;
  }
  /** The escaped (`__String`) name, used as the key in member/export tables. */
  escapedName;
  /** The display name, including the source spelling of private identifiers. */
  name;
  flags;
  checkFlags;
  /** @internal */
  reference;
  // Declaration handles are kept in their wire form until first accessed.
  declarationHandles;
  valueDeclarationHandle;
  declarationsCache;
  valueDeclarationCache;
  parent;
  exportSymbol;
  membersCache;
  exportsCache;
  /** @internal */
  static create(data, storage) {
    return new _Symbol(data, storage);
  }
  constructor(data, storage) {
    if (data.reference.kind !== storage.kind)
      throw new Error(`Symbol ${data.reference.id} has mismatched ownership and storage`);
    this.storage = storage;
    this.reference = data.reference;
    this.escapedName = data.name;
    this.name = symbolName(this);
    this.flags = data.flags;
    this.checkFlags = data.checkFlags ?? 0;
    this.declarationHandles = data.declarations;
    this.valueDeclarationHandle = data.valueDeclaration;
    this.declarationsCache = void 0;
    this.valueDeclarationCache = void 0;
    if (data.parent !== void 0)
      this.parent = data.parent;
    if (data.exportSymbol !== void 0)
      this.exportSymbol = data.exportSymbol;
  }
  get declarations() {
    return this.declarationsCache ??= this.declarationHandles?.map((handle) => this.createDeclarationHandle(handle)) ?? [];
  }
  get valueDeclaration() {
    if (this.valueDeclarationCache === void 0 && this.valueDeclarationHandle) {
      this.valueDeclarationCache = this.createDeclarationHandle(this.valueDeclarationHandle);
    }
    return this.valueDeclarationCache;
  }
  createDeclarationHandle(handle) {
    return this.storage.kind === SymbolOwnerKind.Snapshot ? this.storage.registry.createNodeHandle(handle) : NodeHandle.create(
      handle,
      /*canonicalProject*/
      void 0,
      this.storage.owner
    );
  }
  get getParent() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getParent", function() {
      if (!owner.parent)
        return void 0;
      return owner.fetchSymbol("getParentOfSymbol", owner.parent);
    }, function* () {
      if (!owner.parent)
        return void 0;
      return yield* owner.fetchSymbol.gen("getParentOfSymbol", owner.parent);
    });
  }
  /**
   * Get this symbol's members keyed by escaped name. The result is cached on
   * the symbol, so repeated calls do not round-trip to the server.
   */
  get getMembers() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getMembers", function() {
      return owner.membersCache ??= owner.fetchSymbolTable("getMembersOfSymbol");
    }, function* () {
      return owner.membersCache ??= yield* owner.fetchSymbolTable.gen("getMembersOfSymbol");
    });
  }
  /**
   * Get this symbol's exports keyed by escaped name. The result is cached on
   * the symbol, so repeated calls do not round-trip to the server.
   */
  get getExports() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getExports", function() {
      return owner.exportsCache ??= owner.fetchSymbolTable("getExportsOfSymbol");
    }, function* () {
      return owner.exportsCache ??= yield* owner.fetchSymbolTable.gen("getExportsOfSymbol");
    });
  }
  get fetchSymbolTable() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchSymbolTable", function(method) {
      const symbols = owner.fetchSymbols(method);
      const table = /* @__PURE__ */ new Map();
      for (const symbol of symbols) {
        table.set(symbol.escapedName, symbol);
      }
      return table;
    }, function* (method) {
      const symbols = yield* owner.fetchSymbols.gen(method);
      const table = /* @__PURE__ */ new Map();
      for (const symbol of symbols) {
        table.set(symbol.escapedName, symbol);
      }
      return table;
    });
  }
  get getExportSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getExportSymbol", function() {
      if (!owner.exportSymbol)
        return owner;
      return owner.fetchSymbol("getExportSymbolOfSymbol", owner.exportSymbol);
    }, function* () {
      if (!owner.exportSymbol)
        return owner;
      return yield* owner.fetchSymbol.gen("getExportSymbolOfSymbol", owner.exportSymbol);
    });
  }
  get getJsDocTags() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getJsDocTags", function(checker) {
      return checker.getJsDocTagsOfSymbol(owner);
    }, function* (checker) {
      return yield* checker.getJsDocTagsOfSymbol.gen(owner);
    });
  }
  get getDocumentationComment() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getDocumentationComment", function(checker) {
      return checker.getDocumentationCommentOfSymbol(owner);
    }, function* (checker) {
      return yield* checker.getDocumentationCommentOfSymbol.gen(owner);
    });
  }
  get fetchSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchSymbol", function(method, reference) {
      if (owner.storage.kind === SymbolOwnerKind.Snapshot) {
        return owner.storage.registry.fetchSymbol(owner, method, reference);
      }
      const fileOwner = owner.storage.owner;
      const cached = reference.file === fileOwner.record.descriptor.nodeId ? fileOwner.record.symbolsById.get(reference.id) : void 0;
      if (cached)
        return cached;
      const data = fileOwner.api.client.apiRequest(method, { symbol: owner.reference });
      if (!data)
        throw new Error(`${method} returned null symbol for Symbol ${owner.id}`);
      return owner.internFileSymbol(fileOwner, data);
    }, function* (method, reference) {
      if (owner.storage.kind === SymbolOwnerKind.Snapshot) {
        return yield* owner.storage.registry.fetchSymbol.gen(owner, method, reference);
      }
      const fileOwner = owner.storage.owner;
      const cached = reference.file === fileOwner.record.descriptor.nodeId ? fileOwner.record.symbolsById.get(reference.id) : void 0;
      if (cached)
        return cached;
      const data = yield* apiRequest(method, { symbol: owner.reference });
      if (!data)
        throw new Error(`${method} returned null symbol for Symbol ${owner.id}`);
      return owner.internFileSymbol(fileOwner, data);
    });
  }
  get fetchSymbols() {
    const owner = this;
    return cacheGeneratorMethod(owner, "fetchSymbols", function(method) {
      if (owner.storage.kind === SymbolOwnerKind.Snapshot) {
        return owner.storage.registry.fetchSymbols(owner, method);
      }
      const fileOwner = owner.storage.owner;
      const data = fileOwner.api.client.apiRequest(method, { symbol: owner.reference });
      return data?.map((symbol) => owner.internFileSymbol(fileOwner, symbol)) ?? [];
    }, function* (method) {
      if (owner.storage.kind === SymbolOwnerKind.Snapshot) {
        return yield* owner.storage.registry.fetchSymbols.gen(owner, method);
      }
      const fileOwner = owner.storage.owner;
      const data = yield* apiRequest(method, { symbol: owner.reference });
      return data?.map((symbol) => owner.internFileSymbol(fileOwner, symbol)) ?? [];
    });
  }
  internFileSymbol(fileOwner, data) {
    validateSymbolResponse(data);
    const reference = data.reference;
    if (reference.kind !== SymbolOwnerKind.File)
      throw new Error(`Symbol ${reference.id} is not file-owned`);
    return fileOwner.api.sourceFileCache.getOrCreateSymbol(fileOwner.record, reference.file, reference.id, () => _Symbol.create(data, { kind: SymbolOwnerKind.File, owner: fileOwner }));
  }
};
var ConditionalTypeRootObject = class {
  node;
  checkType;
  extendsType;
  isDistributive;
  inferTypeParameters;
  outerTypeParameters;
  alias;
  constructor(data, node, registry) {
    this.node = registry.createNodeHandle(node);
    this.checkType = registry.getOrCreateType(data.checkType);
    this.extendsType = registry.getOrCreateType(data.extendsType);
    this.isDistributive = data.isDistributive;
    this.inferTypeParameters = (data.inferTypeParameters ?? []).map((type) => registry.getOrCreateType(type));
    this.outerTypeParameters = (data.outerTypeParameters ?? []).map((type) => registry.getOrCreateType(type));
    this.alias = data.alias && {
      symbol: registry.getOrCreateSymbol(data.alias.symbol),
      typeArguments: (data.alias.typeArguments ?? []).map((type) => registry.getOrCreateType(type))
    };
  }
};
var TypeObject = class {
  conditionalRootNode;
  objectRegistry;
  // Fields included in TypeResponse. References to other objects are stored as IDs
  // and resolved lazily via the object registry.
  id;
  flags;
  objectFlags;
  symbol;
  value;
  intrinsicName;
  escapedName;
  isThisType;
  freshType;
  regularType;
  origin;
  target;
  tupleType;
  typeParameters;
  outerTypeParameters;
  localTypeParameters;
  thisType;
  aliasTypeArguments;
  aliasSymbol;
  elementFlags;
  fixedLength;
  readonly;
  labeledElementDeclarations;
  texts;
  objectType;
  indexType;
  checkType;
  extendsType;
  baseType;
  substConstraint;
  typeParameter;
  constraintType;
  nameType;
  templateType;
  // Cached results of lazy fetches, not included in TypeResponse
  // (typically because they require some amount of computation or
  // could cause an arbitrarily large number of types to be cached
  // on the server for ID-based lookup). `false` is a sentinel value
  // indicating a fetch has not yet occurred.
  trueType;
  falseType;
  constraint;
  default;
  nonNullableType;
  apparentType;
  reducedType;
  properties;
  apparentProperties;
  callSignatures;
  constructSignatures;
  indexInfos;
  baseTypes;
  types;
  stringIndexType;
  numberIndexType;
  constructor(data, objectRegistry) {
    this.objectRegistry = objectRegistry;
    this.id = data.id;
    this.flags = data.flags;
    this.objectFlags = data.objectFlags ?? 0;
    if (data.symbol !== void 0)
      this.symbol = data.symbol;
    const typeValue = data.value;
    if (typeValue != void 0) {
      const value = typeValue;
      if (data.flags & TypeFlags.BigIntLiteral) {
        this.value = BigInt(value);
      } else if (data.flags & TypeFlags.NumberLiteral && typeof value === "string") {
        if (value === "+Infinity") {
          this.value = Infinity;
        } else if (value === "-Infinity") {
          this.value = -Infinity;
        } else {
          this.value = NaN;
        }
      } else {
        this.value = value;
      }
    }
    if (data.intrinsicName !== void 0)
      this.intrinsicName = data.intrinsicName;
    if (data.escapedName !== void 0)
      this.escapedName = data.escapedName;
    this.isThisType = data.isThisType ?? false;
    if (data.freshType !== void 0)
      this.freshType = data.freshType;
    if (data.regularType !== void 0)
      this.regularType = data.regularType;
    if (data.origin !== void 0)
      this.origin = data.origin;
    if (data.target !== void 0)
      this.target = data.target;
    this.tupleType = data.isTupleType ?? false;
    this.typeParameters = data.typeParameters ?? [];
    this.outerTypeParameters = data.outerTypeParameters ?? [];
    this.localTypeParameters = data.localTypeParameters ?? [];
    if (data.thisType !== void 0)
      this.thisType = data.thisType;
    this.aliasTypeArguments = data.aliasTypeArguments ?? [];
    if (data.aliasSymbol !== void 0)
      this.aliasSymbol = data.aliasSymbol;
    if (data.fixedLength !== void 0) {
      this.elementFlags = data.elementFlags ?? [];
      this.fixedLength = data.fixedLength;
    }
    if (data.readonly !== void 0)
      this.readonly = data.readonly;
    if (data.labeledElementDeclarations !== void 0) {
      this.labeledElementDeclarations = data.labeledElementDeclarations.map((handle) => handle ? objectRegistry.createNodeHandle(handle) : void 0);
    }
    if (data.texts !== void 0)
      this.texts = data.texts;
    if (data.objectType !== void 0)
      this.objectType = data.objectType;
    if (data.indexType !== void 0)
      this.indexType = data.indexType;
    if (data.checkType !== void 0)
      this.checkType = data.checkType;
    if (data.extendsType !== void 0)
      this.extendsType = data.extendsType;
    this.conditionalRootNode = data.conditionalRootNode;
    if (data.baseType !== void 0)
      this.baseType = data.baseType;
    if (data.substConstraint !== void 0)
      this.substConstraint = data.substConstraint;
    if (data.typeParameter !== void 0)
      this.typeParameter = data.typeParameter;
    if (data.constraintType !== void 0)
      this.constraintType = data.constraintType;
    if (data.nameType !== void 0)
      this.nameType = data.nameType;
    if (data.templateType !== void 0)
      this.templateType = data.templateType;
    this.trueType = false;
    this.falseType = false;
    this.constraint = false;
    this.default = false;
    this.nonNullableType = false;
    this.apparentType = false;
    this.reducedType = false;
    this.properties = false;
    this.apparentProperties = false;
    this.callSignatures = false;
    this.constructSignatures = false;
    this.indexInfos = false;
    this.baseTypes = false;
    this.types = false;
    this.stringIndexType = false;
    this.numberIndexType = false;
  }
  get getSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getSymbol", function() {
      return owner.objectRegistry.fetchSymbol(owner, "getSymbolOfType", owner.symbol);
    }, function* () {
      return yield* owner.objectRegistry.fetchSymbol.gen(owner, "getSymbolOfType", owner.symbol);
    });
  }
  get getProperties() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getProperties", function() {
      if (owner.properties === false) {
        owner.properties = owner.objectRegistry.fetchPropertiesOfType(owner);
      }
      return owner.properties;
    }, function* () {
      if (owner.properties === false) {
        owner.properties = yield* owner.objectRegistry.fetchPropertiesOfType.gen(owner);
      }
      return owner.properties;
    });
  }
  get getProperty() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getProperty", function(propertyName) {
      return owner.objectRegistry.fetchPropertyOfType(owner, propertyName);
    }, function* (propertyName) {
      return yield* owner.objectRegistry.fetchPropertyOfType.gen(owner, propertyName);
    });
  }
  get getApparentProperties() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getApparentProperties", function() {
      if (owner.apparentProperties === false) {
        owner.apparentProperties = owner.objectRegistry.fetchApparentPropertiesOfType(owner);
      }
      return owner.apparentProperties;
    }, function* () {
      if (owner.apparentProperties === false) {
        owner.apparentProperties = yield* owner.objectRegistry.fetchApparentPropertiesOfType.gen(owner);
      }
      return owner.apparentProperties;
    });
  }
  get getCallSignatures() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getCallSignatures", function() {
      if (owner.callSignatures === false) {
        owner.callSignatures = owner.objectRegistry.fetchSignaturesOfType(owner, SignatureKind.Call);
      }
      return owner.callSignatures;
    }, function* () {
      if (owner.callSignatures === false) {
        owner.callSignatures = yield* owner.objectRegistry.fetchSignaturesOfType.gen(owner, SignatureKind.Call);
      }
      return owner.callSignatures;
    });
  }
  get getConstructSignatures() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getConstructSignatures", function() {
      if (owner.constructSignatures === false) {
        owner.constructSignatures = owner.objectRegistry.fetchSignaturesOfType(owner, SignatureKind.Construct);
      }
      return owner.constructSignatures;
    }, function* () {
      if (owner.constructSignatures === false) {
        owner.constructSignatures = yield* owner.objectRegistry.fetchSignaturesOfType.gen(owner, SignatureKind.Construct);
      }
      return owner.constructSignatures;
    });
  }
  get getNonNullableType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getNonNullableType", function() {
      const result = owner.objectRegistry.fetchType(owner, "getNonNullableType", owner.nonNullableType);
      owner.nonNullableType = result.id;
      return result;
    }, function* () {
      const result = yield* owner.objectRegistry.fetchType.gen(owner, "getNonNullableType", owner.nonNullableType);
      owner.nonNullableType = result.id;
      return result;
    });
  }
  get getStringIndexType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getStringIndexType", function() {
      if (owner.stringIndexType === false) {
        owner.stringIndexType = owner.getStringIndexTypeWorker();
      }
      return owner.stringIndexType;
    }, function* () {
      if (owner.stringIndexType === false) {
        owner.stringIndexType = yield* owner.getStringIndexTypeWorker.gen();
      }
      return owner.stringIndexType;
    });
  }
  get getStringIndexTypeWorker() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getStringIndexTypeWorker", function() {
      const infos = owner.getIndexInfos();
      return infos.find((info) => (info.keyType.flags & TypeFlags.String) !== 0)?.valueType;
    }, function* () {
      const infos = yield* owner.getIndexInfos.gen();
      return infos.find((info) => (info.keyType.flags & TypeFlags.String) !== 0)?.valueType;
    });
  }
  get getNumberIndexType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getNumberIndexType", function() {
      if (owner.numberIndexType === false) {
        owner.numberIndexType = owner.getNumberIndexTypeWorker();
      }
      return owner.numberIndexType;
    }, function* () {
      if (owner.numberIndexType === false) {
        owner.numberIndexType = yield* owner.getNumberIndexTypeWorker.gen();
      }
      return owner.numberIndexType;
    });
  }
  get getNumberIndexTypeWorker() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getNumberIndexTypeWorker", function() {
      const infos = owner.getIndexInfos();
      return infos.find((info) => (info.keyType.flags & TypeFlags.Number) !== 0)?.valueType;
    }, function* () {
      const infos = yield* owner.getIndexInfos.gen();
      return infos.find((info) => (info.keyType.flags & TypeFlags.Number) !== 0)?.valueType;
    });
  }
  get getApparentType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getApparentType", function() {
      const result = owner.objectRegistry.fetchType(owner, "getApparentType", owner.apparentType);
      owner.apparentType = result.id;
      return result;
    }, function* () {
      const result = yield* owner.objectRegistry.fetchType.gen(owner, "getApparentType", owner.apparentType);
      owner.apparentType = result.id;
      return result;
    });
  }
  get getReducedType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getReducedType", function() {
      const result = owner.objectRegistry.fetchType(owner, "getReducedType", owner.reducedType);
      owner.reducedType = result.id;
      return result;
    }, function* () {
      const result = yield* owner.objectRegistry.fetchType.gen(owner, "getReducedType", owner.reducedType);
      owner.reducedType = result.id;
      return result;
    });
  }
  get getIndexInfos() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getIndexInfos", function() {
      if (owner.indexInfos === false) {
        owner.indexInfos = owner.objectRegistry.fetchIndexInfosOfType(owner);
      }
      return owner.indexInfos;
    }, function* () {
      if (owner.indexInfos === false) {
        owner.indexInfos = yield* owner.objectRegistry.fetchIndexInfosOfType.gen(owner);
      }
      return owner.indexInfos;
    });
  }
  get getAliasSymbol() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getAliasSymbol", function() {
      return owner.objectRegistry.fetchSymbol(owner, "getAliasSymbolOfType", owner.aliasSymbol);
    }, function* () {
      return yield* owner.objectRegistry.fetchSymbol.gen(owner, "getAliasSymbolOfType", owner.aliasSymbol);
    });
  }
  get getTarget() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTarget", function() {
      return owner.objectRegistry.fetchType(owner, "getTargetOfType", owner.target);
    }, function* () {
      return yield* owner.objectRegistry.fetchType.gen(owner, "getTargetOfType", owner.target);
    });
  }
  get getFreshType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getFreshType", function() {
      return owner.objectRegistry.fetchOptionalType(owner, "getFreshTypeOfType", owner.freshType);
    }, function* () {
      return yield* owner.objectRegistry.fetchOptionalType.gen(owner, "getFreshTypeOfType", owner.freshType);
    });
  }
  get getRegularType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getRegularType", function() {
      return owner.objectRegistry.fetchOptionalType(owner, "getRegularTypeOfType", owner.regularType);
    }, function* () {
      return yield* owner.objectRegistry.fetchOptionalType.gen(owner, "getRegularTypeOfType", owner.regularType);
    });
  }
  get getOrigin() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getOrigin", function() {
      return owner.objectRegistry.fetchOptionalType(owner, "getOriginOfType", owner.origin);
    }, function* () {
      return yield* owner.objectRegistry.fetchOptionalType.gen(owner, "getOriginOfType", owner.origin);
    });
  }
  get getTypes() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTypes", function() {
      if (!(owner.flags & (TypeFlags.UnionOrIntersection | TypeFlags.TemplateLiteral))) {
        return void 0;
      }
      if (owner.types === false) {
        owner.types = owner.objectRegistry.fetchTypes(owner, "getTypesOfType");
      }
      return owner.types;
    }, function* () {
      if (!(owner.flags & (TypeFlags.UnionOrIntersection | TypeFlags.TemplateLiteral))) {
        return void 0;
      }
      if (owner.types === false) {
        owner.types = yield* owner.objectRegistry.fetchTypes.gen(owner, "getTypesOfType");
      }
      return owner.types;
    });
  }
  get getTypeParameters() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTypeParameters", function() {
      return owner.objectRegistry.fetchTypes(owner, "getTypeParametersOfType", owner.typeParameters);
    }, function* () {
      return yield* owner.objectRegistry.fetchTypes.gen(owner, "getTypeParametersOfType", owner.typeParameters);
    });
  }
  get getOuterTypeParameters() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getOuterTypeParameters", function() {
      return owner.objectRegistry.fetchTypes(owner, "getOuterTypeParametersOfType", owner.outerTypeParameters);
    }, function* () {
      return yield* owner.objectRegistry.fetchTypes.gen(owner, "getOuterTypeParametersOfType", owner.outerTypeParameters);
    });
  }
  get getLocalTypeParameters() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getLocalTypeParameters", function() {
      return owner.objectRegistry.fetchTypes(owner, "getLocalTypeParametersOfType", owner.localTypeParameters);
    }, function* () {
      return yield* owner.objectRegistry.fetchTypes.gen(owner, "getLocalTypeParametersOfType", owner.localTypeParameters);
    });
  }
  get getThisType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getThisType", function() {
      return owner.objectRegistry.fetchOptionalType(owner, "getThisTypeOfType", owner.thisType);
    }, function* () {
      return yield* owner.objectRegistry.fetchOptionalType.gen(owner, "getThisTypeOfType", owner.thisType);
    });
  }
  get getAliasTypeArguments() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getAliasTypeArguments", function() {
      return owner.objectRegistry.fetchTypes(owner, "getAliasTypeArgumentsOfType", owner.aliasTypeArguments);
    }, function* () {
      return yield* owner.objectRegistry.fetchTypes.gen(owner, "getAliasTypeArgumentsOfType", owner.aliasTypeArguments);
    });
  }
  get getTypeParameter() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTypeParameter", function() {
      return owner.objectRegistry.fetchType(owner, "getTypeParameterOfMappedType", owner.typeParameter);
    }, function* () {
      return yield* owner.objectRegistry.fetchType.gen(owner, "getTypeParameterOfMappedType", owner.typeParameter);
    });
  }
  get getConstraintType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getConstraintType", function() {
      return owner.objectRegistry.fetchType(owner, "getConstraintTypeOfMappedType", owner.constraintType);
    }, function* () {
      return yield* owner.objectRegistry.fetchType.gen(owner, "getConstraintTypeOfMappedType", owner.constraintType);
    });
  }
  get getNameType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getNameType", function() {
      return owner.objectRegistry.fetchOptionalType(owner, "getNameTypeOfMappedType", owner.nameType);
    }, function* () {
      return yield* owner.objectRegistry.fetchOptionalType.gen(owner, "getNameTypeOfMappedType", owner.nameType);
    });
  }
  get getTemplateType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTemplateType", function() {
      return owner.objectRegistry.fetchType(owner, "getTemplateTypeOfMappedType", owner.templateType);
    }, function* () {
      return yield* owner.objectRegistry.fetchType.gen(owner, "getTemplateTypeOfMappedType", owner.templateType);
    });
  }
  get getObjectType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getObjectType", function() {
      return owner.objectRegistry.fetchType(owner, "getObjectTypeOfType", owner.objectType);
    }, function* () {
      return yield* owner.objectRegistry.fetchType.gen(owner, "getObjectTypeOfType", owner.objectType);
    });
  }
  get getIndexType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getIndexType", function() {
      return owner.objectRegistry.fetchType(owner, "getIndexTypeOfType", owner.indexType);
    }, function* () {
      return yield* owner.objectRegistry.fetchType.gen(owner, "getIndexTypeOfType", owner.indexType);
    });
  }
  get getRoot() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getRoot", function() {
      if (owner.conditionalRootNode === void 0)
        throw new Error("Type has no conditional root");
      return owner.objectRegistry.fetchConditionalRoot(owner, owner.conditionalRootNode);
    }, function* () {
      if (owner.conditionalRootNode === void 0)
        throw new Error("Type has no conditional root");
      return yield* owner.objectRegistry.fetchConditionalRoot.gen(owner, owner.conditionalRootNode);
    });
  }
  get getCheckType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getCheckType", function() {
      return owner.objectRegistry.fetchType(owner, "getCheckTypeOfType", owner.checkType);
    }, function* () {
      return yield* owner.objectRegistry.fetchType.gen(owner, "getCheckTypeOfType", owner.checkType);
    });
  }
  get getExtendsType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getExtendsType", function() {
      return owner.objectRegistry.fetchType(owner, "getExtendsTypeOfType", owner.extendsType);
    }, function* () {
      return yield* owner.objectRegistry.fetchType.gen(owner, "getExtendsTypeOfType", owner.extendsType);
    });
  }
  get getBaseType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getBaseType", function() {
      return owner.objectRegistry.fetchType(owner, "getBaseTypeOfType", owner.baseType);
    }, function* () {
      return yield* owner.objectRegistry.fetchType.gen(owner, "getBaseTypeOfType", owner.baseType);
    });
  }
  get getConstraint() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getConstraint", function() {
      if (owner.flags & TypeFlags.TypeParameter) {
        const result = owner.objectRegistry.fetchOptionalType(owner, "getConstraintOfTypeParameter", owner.constraint);
        owner.constraint = result ? result.id : 0;
        return result;
      }
      return owner.objectRegistry.fetchType(owner, "getConstraintOfType", owner.substConstraint);
    }, function* () {
      if (owner.flags & TypeFlags.TypeParameter) {
        const result = yield* owner.objectRegistry.fetchOptionalType.gen(owner, "getConstraintOfTypeParameter", owner.constraint);
        owner.constraint = result ? result.id : 0;
        return result;
      }
      return yield* owner.objectRegistry.fetchType.gen(owner, "getConstraintOfType", owner.substConstraint);
    });
  }
  get getDefault() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getDefault", function() {
      const result = owner.objectRegistry.fetchOptionalType(owner, "getDefaultFromTypeParameter", owner.default);
      owner.default = result ? result.id : 0;
      return result;
    }, function* () {
      const result = yield* owner.objectRegistry.fetchOptionalType.gen(owner, "getDefaultFromTypeParameter", owner.default);
      owner.default = result ? result.id : 0;
      return result;
    });
  }
  get getTrueType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTrueType", function() {
      const result = owner.objectRegistry.fetchType(owner, "getTrueTypeOfConditionalType", owner.trueType);
      owner.trueType = result.id;
      return result;
    }, function* () {
      const result = yield* owner.objectRegistry.fetchType.gen(owner, "getTrueTypeOfConditionalType", owner.trueType);
      owner.trueType = result.id;
      return result;
    });
  }
  get getFalseType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getFalseType", function() {
      const result = owner.objectRegistry.fetchType(owner, "getFalseTypeOfConditionalType", owner.falseType);
      owner.falseType = result.id;
      return result;
    }, function* () {
      const result = yield* owner.objectRegistry.fetchType.gen(owner, "getFalseTypeOfConditionalType", owner.falseType);
      owner.falseType = result.id;
      return result;
    });
  }
  /**
   * Get the base types of this type. Returns `undefined` for any type that is
   * not a class or interface.
   */
  get getBaseTypes() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getBaseTypes", function() {
      if (!owner.isClassOrInterface()) {
        return void 0;
      }
      if (owner.baseTypes === false) {
        owner.baseTypes = owner.objectRegistry.fetchBaseTypes(owner);
      }
      return owner.baseTypes;
    }, function* () {
      if (!owner.isClassOrInterface()) {
        return void 0;
      }
      if (owner.baseTypes === false) {
        owner.baseTypes = yield* owner.objectRegistry.fetchBaseTypes.gen(owner);
      }
      return owner.baseTypes;
    });
  }
  isClassOrInterface() {
    return isClassOrInterfaceType(this);
  }
  isUnionType() {
    return isUnionType(this);
  }
  isIntersectionType() {
    return isIntersectionType(this);
  }
  isObjectType() {
    return isObjectType(this);
  }
  isIntrinsicType() {
    return isIntrinsicType(this);
  }
  isErrorType() {
    return isErrorType(this);
  }
  isLiteralType() {
    return isLiteralType(this);
  }
  isStringLiteralType() {
    return isStringLiteralType(this);
  }
  isNumberLiteralType() {
    return isNumberLiteralType(this);
  }
  isBigIntLiteralType() {
    return isBigIntLiteralType(this);
  }
  isBooleanLiteralType() {
    return isBooleanLiteralType(this);
  }
  isUniqueESSymbolType() {
    return isUniqueESSymbolType(this);
  }
  isTypeReference() {
    return isTypeReference(this);
  }
  isTupleType() {
    return this.tupleType;
  }
  isTupleTypeTarget() {
    return this.fixedLength !== void 0;
  }
  isIndexType() {
    return isIndexType(this);
  }
  isIndexedAccessType() {
    return isIndexedAccessType(this);
  }
  isConditionalType() {
    return isConditionalType(this);
  }
  isSubstitutionType() {
    return isSubstitutionType(this);
  }
  isTemplateLiteralType() {
    return isTemplateLiteralType(this);
  }
  isStringMappingType() {
    return isStringMappingType(this);
  }
  isTypeParameter() {
    return isTypeParameter(this);
  }
  isMappedType() {
    return !!(this.flags & TypeFlags.Object) && !!(this.objectFlags & ObjectFlags.Mapped);
  }
};
function isUnionType(type) {
  return (type.flags & TypeFlags.Union) !== 0;
}
function isIntersectionType(type) {
  return (type.flags & TypeFlags.Intersection) !== 0;
}
function isObjectType(type) {
  return (type.flags & TypeFlags.Object) !== 0;
}
function isClassOrInterfaceType(type) {
  return isObjectType(type) && (type.objectFlags & ObjectFlags.ClassOrInterface) !== 0;
}
function isIntrinsicType(type) {
  return (type.flags & TypeFlags.Intrinsic) !== 0;
}
function isErrorType(type) {
  return isIntrinsicType(type) && type.intrinsicName === "error";
}
function isLiteralType(type) {
  return (type.flags & TypeFlags.Literal) !== 0;
}
function isStringLiteralType(type) {
  return (type.flags & TypeFlags.StringLiteral) !== 0;
}
function isNumberLiteralType(type) {
  return (type.flags & TypeFlags.NumberLiteral) !== 0;
}
function isBigIntLiteralType(type) {
  return (type.flags & TypeFlags.BigIntLiteral) !== 0;
}
function isBooleanLiteralType(type) {
  return (type.flags & TypeFlags.BooleanLiteral) !== 0;
}
function isUniqueESSymbolType(type) {
  return (type.flags & TypeFlags.UniqueESSymbol) !== 0;
}
function isTypeReference(type) {
  return isObjectType(type) && (type.objectFlags & ObjectFlags.Reference) !== 0;
}
function isIndexType(type) {
  return (type.flags & TypeFlags.Index) !== 0;
}
function isIndexedAccessType(type) {
  return (type.flags & TypeFlags.IndexedAccess) !== 0;
}
function isConditionalType(type) {
  return (type.flags & TypeFlags.Conditional) !== 0;
}
function isSubstitutionType(type) {
  return (type.flags & TypeFlags.Substitution) !== 0;
}
function isTemplateLiteralType(type) {
  return (type.flags & TypeFlags.TemplateLiteral) !== 0;
}
function isStringMappingType(type) {
  return (type.flags & TypeFlags.StringMapping) !== 0;
}
function isTypeParameter(type) {
  return (type.flags & TypeFlags.TypeParameter) !== 0;
}
var Signature = class _Signature {
  flags;
  objectRegistry;
  id;
  project;
  declarationHandle;
  declarationCache;
  typeParameters;
  parameters;
  thisParameter;
  target;
  returnType;
  typeArguments;
  /** @internal */
  static create(data, project, objectRegistry) {
    return new _Signature(data, project, objectRegistry);
  }
  constructor(data, project, objectRegistry) {
    this.id = data.id;
    this.flags = data.flags ?? 0;
    this.objectRegistry = objectRegistry;
    this.project = project;
    this.declarationHandle = data.declaration;
    this.declarationCache = void 0;
    this.typeParameters = data.typeParameters ?? [];
    this.parameters = data.parameters ?? [];
    this.thisParameter = data.thisParameter;
    this.target = data.target;
    this.returnType = false;
    this.typeArguments = false;
  }
  get declaration() {
    if (this.declarationCache === void 0 && this.declarationHandle) {
      this.declarationCache = this.objectRegistry.createNodeHandle(this.declarationHandle);
    }
    return this.declarationCache;
  }
  get getTypeParameters() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTypeParameters", function() {
      return owner.objectRegistry.fetchTypes(owner, "getTypeParametersOfSignature", owner.typeParameters);
    }, function* () {
      return yield* owner.objectRegistry.fetchTypes.gen(owner, "getTypeParametersOfSignature", owner.typeParameters);
    });
  }
  /** Get inferred or explicit type arguments; empty when this signature has no instantiation. */
  get getTypeArguments() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTypeArguments", function() {
      const result = owner.objectRegistry.fetchTypes(owner, "getTypeArgumentsForResolvedSignature", owner.typeArguments || void 0);
      owner.typeArguments = result.map((type) => type.id);
      return result;
    }, function* () {
      const result = yield* owner.objectRegistry.fetchTypes.gen(owner, "getTypeArgumentsForResolvedSignature", owner.typeArguments || void 0);
      owner.typeArguments = result.map((type) => type.id);
      return result;
    });
  }
  get getParameters() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getParameters", function() {
      return owner.objectRegistry.fetchSymbols(owner, "getParametersOfSignature", owner.parameters);
    }, function* () {
      return yield* owner.objectRegistry.fetchSymbols.gen(owner, "getParametersOfSignature", owner.parameters);
    });
  }
  get getThisParameter() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getThisParameter", function() {
      return owner.objectRegistry.fetchSymbol(owner, "getThisParameterOfSignature", owner.thisParameter);
    }, function* () {
      return yield* owner.objectRegistry.fetchSymbol.gen(owner, "getThisParameterOfSignature", owner.thisParameter);
    });
  }
  get getTarget() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTarget", function() {
      return owner.objectRegistry.fetchSignature(owner, "getTargetOfSignature", owner.target);
    }, function* () {
      return yield* owner.objectRegistry.fetchSignature.gen(owner, "getTargetOfSignature", owner.target);
    });
  }
  get getReturnType() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getReturnType", function() {
      const result = owner.objectRegistry.fetchType(owner, "getReturnTypeOfSignature", owner.returnType);
      owner.returnType = result.id;
      return result;
    }, function* () {
      const result = yield* owner.objectRegistry.fetchType.gen(owner, "getReturnTypeOfSignature", owner.returnType);
      owner.returnType = result.id;
      return result;
    });
  }
  get getTypeParameterAtPosition() {
    const owner = this;
    return cacheGeneratorMethod(owner, "getTypeParameterAtPosition", function(pos) {
      return owner.objectRegistry.fetchTypeParameterAtPosition(owner, pos);
    }, function* (pos) {
      return yield* owner.objectRegistry.fetchTypeParameterAtPosition.gen(owner, pos);
    });
  }
  get hasRestParameter() {
    return (this.flags & SignatureFlags.HasRestParameter) !== 0;
  }
  get isConstruct() {
    return (this.flags & SignatureFlags.Construct) !== 0;
  }
  get isAbstract() {
    return (this.flags & SignatureFlags.Abstract) !== 0;
  }
};

// packages/typescript-hooks/node_modules/typescript/dist/wasm/wasi.js
var errnoSuccess = 0;
var errnoBadFileDescriptor = 8;
var errnoInvalidArgument = 28;
var errnoNoSys = 52;
var fileTypeCharacterDevice = 2;
var eventTypeClock = 0;
var subscriptionClockAbstime = 1;
function instantiateWasmSync(module, options = {}) {
  const host = createWasiHost(options);
  const instance = new WebAssembly.Instance(module, host.imports);
  return host.initialize(instance);
}
function createWasiHost(options) {
  let instance;
  const stdout = options.stdout ?? ((text) => console.log(text));
  const stderr = options.stderr ?? ((text) => console.error(text));
  const decoders = /* @__PURE__ */ new Map();
  const closedDescriptors = /* @__PURE__ */ new Set();
  function getMemory() {
    const memory = instance?.exports.memory;
    if (!(memory instanceof WebAssembly.Memory)) {
      throw new Error("TypeScript WASM reactor did not export its memory");
    }
    return memory;
  }
  function getView() {
    return new DataView(getMemory().buffer);
  }
  function argsSizesGet(countPointer, sizePointer) {
    countPointer >>>= 0;
    sizePointer >>>= 0;
    const view = getView();
    view.setUint32(countPointer, 0, true);
    view.setUint32(sizePointer, 0, true);
    return errnoSuccess;
  }
  function clockTimeGet(clockId, _precision, timePointer) {
    timePointer >>>= 0;
    let nanoseconds;
    switch (clockId) {
      case 0:
        nanoseconds = BigInt(Date.now()) * 1000000n;
        break;
      case 1:
        nanoseconds = BigInt(Math.round(performance.now() * 1e6));
        break;
      default:
        return errnoInvalidArgument;
    }
    getView().setBigUint64(timePointer, nanoseconds, true);
    return errnoSuccess;
  }
  function fdFdstatGet(fd, statPointer) {
    statPointer >>>= 0;
    if (!isOpenStdioDescriptor(fd))
      return errnoBadFileDescriptor;
    const memory = getMemory();
    new Uint8Array(memory.buffer, statPointer, 24).fill(0);
    const view = new DataView(memory.buffer);
    view.setUint8(statPointer, fileTypeCharacterDevice);
    const rights = fd === 0 ? 1n << 1n : 1n << 6n;
    view.setBigUint64(statPointer + 8, rights, true);
    return errnoSuccess;
  }
  function fdFdstatSetFlags(fd, _flags) {
    return isOpenStdioDescriptor(fd) ? errnoSuccess : errnoBadFileDescriptor;
  }
  function fdRead(fd, _iovsPointer, _iovsLength, readPointer) {
    readPointer >>>= 0;
    if (fd !== 0 || closedDescriptors.has(fd))
      return errnoBadFileDescriptor;
    getView().setUint32(readPointer, 0, true);
    return errnoSuccess;
  }
  function fdWrite(fd, iovsPointer, iovsLength, writtenPointer) {
    iovsPointer >>>= 0;
    writtenPointer >>>= 0;
    if (fd !== 1 && fd !== 2 || closedDescriptors.has(fd))
      return errnoBadFileDescriptor;
    const memory = getMemory();
    const view = new DataView(memory.buffer);
    let decoder3 = decoders.get(fd);
    if (!decoder3)
      decoders.set(fd, decoder3 = new TextDecoder());
    let text = "";
    let length = 0;
    for (let i = 0; i < iovsLength; i++) {
      const iovPointer = iovsPointer + i * 8;
      const chunkLength = view.getUint32(
        iovPointer + 4,
        /*littleEndian*/
        true
      );
      text += decoder3.decode(new Uint8Array(memory.buffer, view.getUint32(
        iovPointer,
        /*littleEndian*/
        true
      ), chunkLength), { stream: true });
      length += chunkLength;
    }
    view.setUint32(writtenPointer, length, true);
    if (text) {
      (fd === 1 ? stdout : stderr)(text);
    }
    return errnoSuccess;
  }
  function fdClose(fd) {
    if (!isOpenStdioDescriptor(fd))
      return errnoBadFileDescriptor;
    closedDescriptors.add(fd);
    const decoder3 = decoders.get(fd);
    if (decoder3) {
      decoders.delete(fd);
      const text = decoder3.decode();
      if (text) {
        (fd === 1 ? stdout : stderr)(text);
      }
    }
    return errnoSuccess;
  }
  function isOpenStdioDescriptor(fd) {
    return fd >= 0 && fd <= 2 && !closedDescriptors.has(fd);
  }
  function randomGet(bufferPointer, bufferLength) {
    bufferPointer >>>= 0;
    const buffer = new Uint8Array(getMemory().buffer, bufferPointer, bufferLength);
    for (let offset = 0; offset < buffer.length; offset += 65536) {
      crypto.getRandomValues(buffer.subarray(offset, Math.min(offset + 65536, buffer.length)));
    }
    return errnoSuccess;
  }
  function pollOneoff(subscriptionsPointer, eventsPointer, subscriptionsLength, eventsLengthPointer) {
    subscriptionsPointer >>>= 0;
    eventsPointer >>>= 0;
    eventsLengthPointer >>>= 0;
    if (subscriptionsLength === 0)
      return errnoInvalidArgument;
    const memory = getMemory();
    const view = new DataView(memory.buffer);
    let selected = -1;
    let shortestDelay = Number.POSITIVE_INFINITY;
    for (let i = 0; i < subscriptionsLength; i++) {
      const subscription = subscriptionsPointer + i * 48;
      if (view.getUint8(subscription + 8) !== eventTypeClock)
        continue;
      const clockId = view.getUint32(
        subscription + 16,
        /*littleEndian*/
        true
      );
      if (clockId !== 0 && clockId !== 1)
        return errnoInvalidArgument;
      const timeout = view.getBigUint64(
        subscription + 24,
        /*littleEndian*/
        true
      );
      const flags = view.getUint16(
        subscription + 40,
        /*littleEndian*/
        true
      );
      const now = clockId === 0 ? Date.now() : performance.now();
      const delay = flags & subscriptionClockAbstime ? Number(timeout) / 1e6 - now : Number(timeout) / 1e6;
      if (delay < shortestDelay) {
        selected = subscription;
        shortestDelay = delay;
      }
    }
    if (selected < 0)
      return errnoNoSys;
    const deadline = performance.now() + Math.max(0, shortestDelay);
    while (performance.now() < deadline) {
    }
    new Uint8Array(memory.buffer, eventsPointer, 32).fill(0);
    view.setBigUint64(eventsPointer, view.getBigUint64(
      selected,
      /*littleEndian*/
      true
    ), true);
    view.setUint8(eventsPointer + 10, eventTypeClock);
    view.setUint32(eventsLengthPointer, 1, true);
    return errnoSuccess;
  }
  function unsupported() {
    return errnoNoSys;
  }
  const wasi = {
    args_get: () => errnoSuccess,
    args_sizes_get: argsSizesGet,
    clock_time_get: clockTimeGet,
    environ_get: () => errnoSuccess,
    environ_sizes_get: argsSizesGet,
    fd_close: fdClose,
    fd_fdstat_get: fdFdstatGet,
    fd_fdstat_set_flags: fdFdstatSetFlags,
    fd_filestat_get: unsupported,
    fd_pread: unsupported,
    fd_prestat_dir_name: unsupported,
    fd_prestat_get: () => errnoBadFileDescriptor,
    fd_read: fdRead,
    fd_readdir: unsupported,
    fd_write: fdWrite,
    path_create_directory: unsupported,
    path_filestat_get: unsupported,
    path_filestat_set_times: unsupported,
    path_open: unsupported,
    path_readlink: unsupported,
    path_remove_directory: unsupported,
    path_unlink_file: unsupported,
    poll_oneoff: pollOneoff,
    proc_exit: (code) => {
      throw new Error(`TypeScript WASM runtime exited with code ${code}`);
    },
    random_get: randomGet,
    sched_yield: () => errnoSuccess,
    sock_accept: unsupported
  };
  return {
    imports: {
      wasi_snapshot_preview1: wasi
    },
    initialize(value) {
      instance = value;
      const initialize = instance.exports.typescript_initialize;
      if (typeof initialize !== "function") {
        throw new Error("TypeScript WASM reactor did not export typescript_initialize");
      }
      initialize();
      return instance;
    }
  };
}

// packages/typescript-hooks/node_modules/typescript/dist/wasm/transport.js
var MessageType = {
  Request: 1,
  CallResponse: 2,
  CallError: 3,
  Response: 4,
  Error: 5,
  Call: 6
};
var receiveClosed = 0;
var receiveFailed = 1;
var encoder = new TextEncoder();
var decoder2 = new TextDecoder();
var fileContentDecoder = new Wtf8Decoder("utf-8", { ignoreBOM: true });
var WasmTransport = class {
  lastBytesSent = 0;
  lastBytesReceived = 0;
  exports;
  callbacks = /* @__PURE__ */ new Map();
  fileSystemCallbacks = /* @__PURE__ */ new Map();
  fs;
  stack = [];
  started = false;
  closed = false;
  constructor(options) {
    this.exports = getReactorExports(options.instance);
    const sessionOptions = encoder.encode(JSON.stringify({
      cwd: options.cwd ?? "/",
      useCaseSensitiveFileNames: options.useCaseSensitiveFileNames,
      collectTiming: options.collectTiming
    }));
    this.writeRequest(sessionOptions);
    if (this.exports.create_session(sessionOptions.length) !== 0) {
      throw new Error(`Failed to create TypeScript WASM session: ${this.readResponseText()}`);
    }
    try {
      this.setFileSystem(options.fs);
    } catch (error2) {
      this.exports.close_session();
      throw error2;
    }
  }
  /**
   * Configures file system callbacks. They are validated immediately and
   * read again when the first request starts the session.
   */
  setFileSystem(fs2) {
    this.ensureOpen();
    if (this.started) {
      throw new Error("The TypeScript WASM file system must be configured before the first request");
    }
    configureFileSystemCallbacks(fs2);
    this.fs = fs2;
  }
  requestSync(method, payload) {
    return decoder2.decode(this.requestBinarySync(method, encoder.encode(payload)));
  }
  requestBinarySync(method, payload) {
    const frame = this.startRequest(method, payload);
    const settlement = frame.settlement;
    if (!settlement) {
      throw new Error(`TypeScript WASM request "${method}" is waiting for an asynchronous callback`);
    }
    return this.unwrap(frame, settlement);
  }
  request(method, payload) {
    const response = this.requestBinary(method, encoder.encode(payload));
    const decode = (response2) => ({ ...response2, value: decoder2.decode(response2.value) });
    return response instanceof Promise ? response.then(decode) : decode(response);
  }
  requestBinary(method, payload) {
    const frame = this.startRequest(method, payload);
    const toResponse = (settlement) => {
      const value = this.unwrap(frame, settlement);
      return { value, bytesSent: frame.bytesSent, bytesReceived: value.length };
    };
    if (frame.settlement) {
      return toResponse(frame.settlement);
    }
    return new Promise((resolve, reject) => {
      frame.onSettle = (settlement) => {
        try {
          resolve(toResponse(settlement));
        } catch (error2) {
          reject(error2);
        }
      };
    });
  }
  registerCallback(name, callback) {
    this.ensureOpen();
    this.callbacks.set(name, callback);
  }
  unregisterCallback(name) {
    this.callbacks.delete(name);
  }
  setFile(path3, content) {
    this.ensureOpen();
    const pathBytes = encoder.encode(path3);
    const contentBytes = encodeWtf8(content);
    this.writeRequest(pathBytes, contentBytes);
    if (this.exports.set_file(pathBytes.length, contentBytes.length) !== 0) {
      throw new Error(`Failed to write ${path3}: ${this.readResponseText()}`);
    }
  }
  /** Read a file from the reactor's in-memory filesystem. */
  readFile(path3) {
    this.ensureOpen();
    const pathBytes = encoder.encode(path3);
    this.writeRequest(pathBytes);
    const status = this.exports.read_file(pathBytes.length);
    if (status === 2)
      return void 0;
    if (status !== 0) {
      throw new Error(`Failed to read ${path3}: ${this.readResponseText()}`);
    }
    return fileContentDecoder.decode(this.readResponseBytes());
  }
  removeFile(path3) {
    this.ensureOpen();
    const pathBytes = encoder.encode(path3);
    this.writeRequest(pathBytes);
    if (this.exports.remove_file(pathBytes.length) !== 0) {
      throw new Error(`Failed to remove ${path3}: ${this.readResponseText()}`);
    }
  }
  close() {
    if (this.closed)
      return;
    this.closed = true;
    try {
      this.exports.close_session();
    } finally {
      this.callbacks.clear();
      this.fileSystemCallbacks.clear();
      this.fs = void 0;
      this.abort(new Error("The TypeScript WASM transport is closed"));
    }
  }
  startRequest(method, payload) {
    this.ensureOpen();
    this.ensureStarted();
    const frame = { kind: "request", method, bytesSent: payload.length };
    this.stack.push(frame);
    this.send(MessageType.Request, method, payload);
    this.pump();
    return frame;
  }
  unwrap(frame, settlement) {
    if (!settlement.ok)
      throw settlement.error;
    this.lastBytesSent = frame.bytesSent;
    this.lastBytesReceived = settlement.value.length;
    return settlement.value;
  }
  /**
   * Exchanges messages with the server until the innermost frame is a
   * callback that has not yet produced its reply, or no frames remain.
   */
  pump() {
    while (this.stack.length > 0) {
      const top = this.stack[this.stack.length - 1];
      if (top.kind === "call") {
        if (!top.reply)
          return;
        this.stack.pop();
        this.send(top.reply.type, top.method, top.reply.payload);
        continue;
      }
      const type = this.exports.receive_message();
      switch (type) {
        case MessageType.Response:
          this.settle(top, { ok: true, value: this.readResponsePayload() });
          break;
        case MessageType.Error:
          this.settle(top, { ok: false, error: new Error(`TypeScript WASM request "${top.method}" failed: ${this.readResponsePayloadText()}`) });
          break;
        case MessageType.Call:
          this.invokeCallback(this.readResponseMethod(), this.readResponsePayloadText());
          break;
        case receiveClosed:
          this.abort(new Error("The TypeScript WASM server stopped"));
          return;
        case receiveFailed:
        default:
          this.abort(new Error(`TypeScript WASM transport failed: ${type === receiveFailed ? this.readResponseText() : `unexpected message type ${type}`}`));
          return;
      }
    }
  }
  settle(frame, settlement) {
    this.stack.splice(this.stack.indexOf(frame), 1);
    frame.settlement = settlement;
    frame.onSettle?.(settlement);
  }
  invokeCallback(method, payload) {
    const frame = { kind: "call", method };
    this.stack.push(frame);
    const succeed = (result2) => {
      frame.reply = { type: MessageType.CallResponse, payload: encoder.encode(result2) };
    };
    const fail2 = (error2) => {
      frame.reply = { type: MessageType.CallError, payload: encoder.encode(error2 instanceof Error ? error2.message : String(error2)) };
    };
    let result;
    try {
      const callback = this.fileSystemCallbacks.get(method) ?? this.callbacks.get(method);
      if (!callback) {
        throw new Error(`No callback is registered for ${method}`);
      }
      result = callback(method, payload);
    } catch (error2) {
      fail2(error2);
      return;
    }
    if (typeof result === "string") {
      succeed(result);
      return;
    }
    result.then(succeed, fail2).then(() => {
      if (this.stack.includes(frame))
        this.pump();
    });
  }
  abort(error2) {
    const frames = this.stack;
    this.stack = [];
    for (const frame of frames) {
      if (frame.kind === "request" && !frame.settlement) {
        frame.settlement = { ok: false, error: error2 };
        frame.onSettle?.(frame.settlement);
      }
    }
  }
  ensureStarted() {
    if (this.started)
      return;
    const fs2 = this.fs;
    const configuration = configureFileSystemCallbacks(fs2);
    for (const name of configuration.callbackNames) {
      const callback = fs2[name];
      this.fileSystemCallbacks.set(name, (_, payload) => {
        const arg = JSON.parse(payload);
        const result = name === "writeFile" ? callback.call(fs2, arg.path, arg.data) : callback.call(fs2, arg);
        return JSON.stringify(encodeFileSystemCallbackResult(name, result));
      });
    }
    const callbacks = encoder.encode(JSON.stringify(configuration.arguments));
    this.writeRequest(callbacks);
    if (this.exports.start_session(callbacks.length) !== 0) {
      throw new Error(`Failed to start TypeScript WASM session: ${this.readResponseText()}`);
    }
    this.started = true;
  }
  send(type, method, payload) {
    const methodBytes = encoder.encode(method);
    this.writeRequest(methodBytes, payload);
    if (this.exports.send_message(type, methodBytes.length, payload.length) !== 0) {
      this.abort(new Error(`TypeScript WASM transport failed: ${this.readResponseText()}`));
    }
  }
  writeRequest(first, second) {
    const total = first.length + (second?.length ?? 0);
    const requestPointer = this.exports.get_request_buffer(total) >>> 0;
    const memory = new Uint8Array(this.exports.memory.buffer);
    memory.set(first, requestPointer);
    if (second) {
      memory.set(second, requestPointer + first.length);
    }
  }
  readResponseText() {
    return decoder2.decode(this.readResponseBytes());
  }
  readResponseMethod() {
    return decoder2.decode(this.readResponseBytes().subarray(0, this.exports.response_method_len()));
  }
  readResponsePayloadText() {
    return decoder2.decode(this.readResponsePayload());
  }
  readResponsePayload() {
    return this.readResponseBytes().subarray(this.exports.response_method_len());
  }
  readResponseBytes() {
    const length = this.exports.response_len();
    if (length === 0)
      return new Uint8Array();
    return new Uint8Array(this.exports.memory.buffer, this.exports.response_ptr() >>> 0, length).slice();
  }
  ensureOpen() {
    if (this.closed) {
      throw new Error("The TypeScript WASM transport is closed");
    }
  }
};
function getReactorExports(instance) {
  const exports = instance.exports;
  const required = [
    "create_session",
    "start_session",
    "close_session",
    "get_request_buffer",
    "send_message",
    "receive_message",
    "set_file",
    "read_file",
    "remove_file",
    "response_ptr",
    "response_len",
    "response_method_len"
  ];
  const missing = required.filter((name) => typeof exports[name] !== "function");
  if (typeof exports.memory !== "object" || exports.memory == void 0 || !exports.memory.buffer) {
    missing.push("memory");
  }
  if (missing.length > 0) {
    throw new Error(`Invalid TypeScript WASM reactor: missing ${missing.join(", ")}`);
  }
  return exports;
}

// packages/typescript-hooks/src/shared/typescript-parser.ts
var parserModule;
function withTypeScriptSourceFile(filePath, content, visit) {
  parserModule ??= new WebAssembly.Module(
    brotliDecompressSync(readFileSync(new URL("./typescript-parser.wasm.br", import.meta.url)))
  );
  const api = new API({
    transport: new WasmTransport({ instance: instantiateWasmSync(parserModule), cwd: process.cwd() })
  });
  try {
    const lease = api.createSourceFile(filePath, content);
    try {
      return visit(lease.sourceFile);
    } finally {
      lease.dispose();
    }
  } finally {
    api.close();
  }
}

// packages/typescript-hooks/src/shared/validation.ts
function isTsFile(filePath) {
  return /\.(?:ts|tsx|mts|cts)$/.test(filePath);
}
function getFileLines(filePath) {
  try {
    const content = fs.readFileSync(filePath, "utf8");
    return content.split("\n");
  } catch {
    return [];
  }
}
function getContextLines(lines, lineNum, contextSize = 1) {
  const line = lineNum;
  const start = Math.max(0, line - contextSize - 1);
  const end = Math.min(lines.length, line + contextSize);
  const context = [];
  for (let i = start; i < end; i++) {
    context.push({
      line: i + 1,
      content: lines[i],
      current: i === line - 1
    });
  }
  return context;
}
function findPackageJson(filePath) {
  let dir = path2.dirname(filePath);
  while (dir !== "/") {
    const packagePath = path2.join(dir, "package.json");
    if (fs.existsSync(packagePath)) {
      return packagePath;
    }
    dir = path2.dirname(dir);
  }
  return null;
}
function getPackageDirectory(filePath) {
  const packageJsonPath = findPackageJson(filePath);
  return packageJsonPath ? path2.dirname(packageJsonPath) : null;
}
function parseAllTypeScriptErrors(output, packageDir) {
  const errors = [];
  const signatures = /* @__PURE__ */ new Map();
  const ansiPattern = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
  const cleanOutput = output.replace(ansiPattern, "");
  const lines = cleanOutput.split("\n");
  for (const line of lines) {
    const match = line.match(/^(.+?)(?:\(|:)(\d+)(?:,|:)(\d+)\)?\s*[-:]?\s*error\s+(TS\d+):\s*(.+)$/);
    if (match) {
      const [, filePath, lineNum, colNum, code, message] = match;
      const absolutePath = path2.isAbsolute(filePath) ? filePath : path2.resolve(packageDir, filePath);
      const fileLines = getFileLines(absolutePath);
      errors.push({
        type: "typescript",
        file: absolutePath,
        line: Number.parseInt(lineNum, 10),
        column: Number.parseInt(colNum, 10),
        code,
        message: message.trim(),
        context: getContextLines(fileLines, Number.parseInt(lineNum, 10))
      });
    }
  }
  return { errors, signatures };
}
function parseESLintErrors(output, filePath) {
  const errors = [];
  const lines = output.split("\n");
  const fileLines = getFileLines(filePath);
  let inFileSection = false;
  for (const line of lines) {
    if (line.trim() === filePath) {
      inFileSection = true;
      continue;
    }
    if (!line.trim() || line.includes("problem") || line.includes("warning")) {
      inFileSection = false;
      continue;
    }
    if (inFileSection) {
      const match = line.match(/^\s*(\d+):(\d+)\s+(error|warning)\s+(.+?)\s\s+(.+)$/);
      if (match) {
        const [, lineNum, colNum, severity, message, rule] = match;
        errors.push({
          type: "eslint",
          file: filePath,
          line: Number.parseInt(lineNum, 10),
          column: Number.parseInt(colNum, 10),
          severity,
          message: message.trim(),
          rule: rule.trim(),
          context: getContextLines(fileLines, Number.parseInt(lineNum, 10))
        });
      }
    }
  }
  return errors;
}
function findDependentFiles(filePath, packageDir) {
  try {
    const fileName = path2.basename(filePath, path2.extname(filePath));
    const relativePath = path2.relative(packageDir, filePath);
    const patterns = [
      `from.*${fileName}`,
      `from.*${relativePath.replace(/\.[tj]sx?$/, "")}`,
      `import.*from.*${fileName}`,
      `require.*${fileName}`
    ];
    const dependentFiles = /* @__PURE__ */ new Set();
    for (const pattern of patterns) {
      try {
        const result = execFileSync(
          "rg",
          [
            "-l",
            "--type-add",
            "tsx:*.tsx",
            "--type-add",
            "jsx:*.jsx",
            "--type",
            "ts",
            "--type",
            "tsx",
            "--type",
            "js",
            "--type",
            "jsx",
            "--",
            pattern,
            packageDir
          ],
          {
            cwd: packageDir,
            stdio: "pipe",
            encoding: "utf8",
            env: process.env
          }
        );
        const files = result.split("\n").slice(0, 10).filter((f) => f.trim() && f !== filePath);
        for (const f of files) {
          dependentFiles.add(f);
        }
      } catch (_e) {
        void _e;
      }
    }
    return Array.from(dependentFiles).slice(0, 5);
  } catch {
    return [];
  }
}
function hasBlockCommentTrivia(block, sourceFile) {
  const fullText = sourceFile.text;
  const leadingComments = getLeadingCommentRanges(fullText, block.statements.pos);
  if (leadingComments && leadingComments.length > 0) return true;
  const blockText = fullText.slice(block.getStart(sourceFile), block.getEnd());
  return /\/\/|\/\*/.test(blockText);
}
function hasBlockRethrow(block) {
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (isThrowStatement(node)) {
      found = true;
      return;
    }
    node.forEachChild(visit);
  };
  visit(block);
  return found;
}
function isIdentifierUsedInBlock(name, block) {
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (isIdentifier(node) && node.text === name) {
      if (!isVariableDeclaration(node.parent) && !isParameterDeclaration(node.parent)) {
        found = true;
        return;
      }
    }
    node.forEachChild(visit);
  };
  visit(block);
  return found;
}
function detectSwallowedErrors(filePath) {
  const content = fs.readFileSync(filePath, "utf-8");
  return withTypeScriptSourceFile(filePath, content, (source) => findSwallowedErrors(filePath, source));
}
function findSwallowedErrors(filePath, sourceFile) {
  const fileLines = getFileLines(filePath);
  const findings = [];
  const visit = (node) => {
    if (isCatchClause(node)) {
      const block = node.block;
      const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      const line = pos.line + 1;
      const column = pos.character + 1;
      if (block.statements.length === 0) {
        if (hasBlockCommentTrivia(block, sourceFile)) {
          findings.push({
            type: "swallowed",
            file: filePath,
            line,
            column,
            pattern: "comment-only-catch",
            message: "Catch block contains only comments \u2014 error is silently discarded.",
            context: getContextLines(fileLines, line)
          });
        } else {
          findings.push({
            type: "swallowed",
            file: filePath,
            line,
            column,
            pattern: "empty-catch",
            message: "Empty catch block silently discards the error.",
            context: getContextLines(fileLines, line)
          });
        }
      } else if (node.variableDeclaration && isIdentifier(node.variableDeclaration.name)) {
        const paramName = node.variableDeclaration.name.text;
        if (!paramName.startsWith("_") && !hasBlockRethrow(block) && !isIdentifierUsedInBlock(paramName, block)) {
          findings.push({
            type: "swallowed",
            file: filePath,
            line,
            column,
            pattern: "error-param-unused",
            message: `Catch parameter '${paramName}' is declared but never used. Prefix with '_' if intentional.`,
            context: getContextLines(fileLines, line)
          });
        }
      }
    }
    if (isCallExpression(node) && isPropertyAccessExpression(node.expression) && node.expression.name.text === "catch" && node.arguments.length === 1) {
      const handler = node.arguments[0];
      if ((isArrowFunction(handler) || isFunctionExpression(handler)) && isBlock(handler.body) && handler.body.statements.length === 0 && !hasBlockCommentTrivia(handler.body, sourceFile)) {
        const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        const line = pos.line + 1;
        findings.push({
          type: "swallowed",
          file: filePath,
          line,
          column: pos.character + 1,
          pattern: "empty-promise-catch",
          message: "Empty .catch() handler silently discards promise rejections.",
          context: getContextLines(fileLines, line)
        });
      }
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return findings;
}
function runProjectTypeCheck(packageDir) {
  try {
    const tsconfigPath = path2.join(packageDir, "tsconfig.json");
    if (!fs.existsSync(tsconfigPath)) {
      return { success: true, errors: [], signatures: /* @__PURE__ */ new Map() };
    }
    const tscCommand = "npx tsc --project tsconfig.json --noEmit --incremental --tsBuildInfoFile ./build/.tsbuildinfo-hook --pretty";
    execSync(tscCommand, {
      cwd: packageDir,
      stdio: "pipe",
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_PATH: path2.join(packageDir, "node_modules")
      }
    });
    return { success: true, errors: [], signatures: /* @__PURE__ */ new Map() };
  } catch (error2) {
    const errorOutput = error2.stdout || error2.stderr || "";
    const { errors, signatures } = parseAllTypeScriptErrors(errorOutput, packageDir);
    return { success: false, errors, signatures };
  }
}
function runESLint(filePath, packageDir) {
  const relativePath = path2.relative(packageDir, filePath);
  try {
    execFileSync("yarn", ["eslint:files", relativePath, "--cache", "--cache-location", "./build/.eslintcache"], {
      cwd: packageDir,
      stdio: "pipe",
      encoding: "utf8"
    });
    return { success: true, errors: [] };
  } catch (lintError) {
    let errorOutput = "";
    const err = lintError;
    if (err.stdout) {
      errorOutput = typeof err.stdout === "string" ? err.stdout : err.stdout.toString("utf8");
    } else if (err.output && Array.isArray(err.output)) {
      const out = err.output[1] || err.output[2];
      errorOutput = out ? typeof out === "string" ? out : out.toString("utf8") : "";
    } else if (err.stderr) {
      errorOutput = typeof err.stderr === "string" ? err.stderr : err.stderr.toString("utf8");
    }
    const errors = parseESLintErrors(errorOutput, filePath);
    return { success: false, errors };
  }
}
function filterDependentFileErrors(allErrors, dependentFiles, _editedFile) {
  const depFileSet = new Set(dependentFiles);
  return allErrors.filter((error2) => {
    if (depFileSet.has(error2.file)) {
      return error2.code === "TS2305" || // Module has no exported member
      error2.code === "TS2339" || // Property does not exist
      error2.code === "TS2345" || // Argument type mismatch
      error2.code === "TS2322" || // Type assignment error
      error2.code === "TS2554" || // Expected arguments error
      error2.code === "TS2741" || // Missing properties
      error2.message.toLowerCase().includes("import") || error2.message.toLowerCase().includes("export");
    }
    return false;
  });
}
function formatErrorsAsYAML(directErrors, externalErrors, signatures) {
  let yaml = "";
  if (directErrors.length > 0) {
    yaml += "errors:\n";
    for (const error2 of directErrors) {
      yaml += `  - type: ${error2.type}
`;
      yaml += `    file: ${error2.file}
`;
      yaml += `    line: ${error2.line}
`;
      yaml += `    column: ${error2.column}
`;
      if ("code" in error2 && error2.code) {
        yaml += `    code: ${error2.code}
`;
      }
      if ("severity" in error2 && error2.severity) {
        yaml += `    severity: ${error2.severity}
`;
      }
      if ("rule" in error2 && error2.rule) {
        yaml += `    rule: ${error2.rule}
`;
      }
      if ("pattern" in error2 && error2.pattern) {
        yaml += `    pattern: ${error2.pattern}
`;
      }
      yaml += `    message: "${error2.message.replace(/"/g, '\\"')}"
`;
      if ("usageRef" in error2 && error2.usageRef) {
        yaml += `    usage_ref: ${error2.usageRef}
`;
      }
      yaml += "    context:\n";
      for (const ctx of error2.context) {
        const marker = ctx.current ? ">" : " ";
        yaml += `      ${marker} ${ctx.line}: "${ctx.content.replace(/"/g, '\\"')}"
`;
      }
    }
  }
  if (externalErrors.length > 0) {
    yaml += "\nexternal:\n";
    const errorsByFile = {};
    for (const error2 of externalErrors) {
      if (!errorsByFile[error2.file]) {
        errorsByFile[error2.file] = [];
      }
      errorsByFile[error2.file].push(error2);
    }
    for (const [file, fileErrors] of Object.entries(errorsByFile)) {
      yaml += `  "${file}":
`;
      for (const error2 of fileErrors) {
        yaml += `    - type: ${error2.type}
`;
        yaml += `      line: ${error2.line}
`;
        yaml += `      column: ${error2.column}
`;
        if (error2.code) {
          yaml += `      code: ${error2.code}
`;
        }
        yaml += `      message: "${error2.message.replace(/"/g, '\\"')}"
`;
        if (error2.context && error2.context.length > 0) {
          const currentLine = error2.context.find((c) => c.current);
          if (currentLine) {
            yaml += `      source: "${currentLine.content.replace(/"/g, '\\"')}"
`;
          }
        }
      }
    }
  }
  if (signatures && signatures.size > 0) {
    yaml += "\nusage:\n";
    for (const [key, info] of signatures) {
      yaml += `  "${key}":
`;
      yaml += `    signature: "${info.signature.replace(/"/g, '\\"')}"
`;
      yaml += `    type: ${info.type}
`;
    }
  }
  return yaml;
}
function checkTypeScriptFile(filePath, logger2, typeChecks = /* @__PURE__ */ new Map()) {
  if (!isTsFile(filePath)) {
    logger2.debug("Skipping non-TypeScript file", { filePath });
    return null;
  }
  if (!fs.existsSync(filePath)) {
    logger2.warn("File not found", { filePath });
    return null;
  }
  logger2.info("Checking TypeScript file", { filePath });
  const packageDir = getPackageDirectory(filePath);
  if (!packageDir) {
    logger2.warn("Could not find package.json for file", { filePath });
    return { additionalContext: `Could not find package.json for file: ${filePath}` };
  }
  logger2.debug("Package directory", { packageDir });
  const typeCheckResult = typeChecks.get(packageDir) ?? runProjectTypeCheck(packageDir);
  typeChecks.set(packageDir, typeCheckResult);
  const eslintResult = runESLint(filePath, packageDir);
  const dependentFiles = findDependentFiles(filePath, packageDir);
  const swallowedErrors = detectSwallowedErrors(filePath);
  const directTsErrors = typeCheckResult.errors.filter((e) => e.file === filePath);
  const directErrors = [...directTsErrors, ...eslintResult.errors, ...swallowedErrors];
  const externalErrors = filterDependentFileErrors(typeCheckResult.errors, dependentFiles, filePath);
  if (directErrors.length > 0 || externalErrors.length > 0) {
    const yamlOutput = formatErrorsAsYAML(directErrors, externalErrors, typeCheckResult.signatures);
    const errorSummary = `Found ${directErrors.length} direct error(s)${externalErrors.length > 0 ? ` and ${externalErrors.length} error(s) in dependent files` : ""}`;
    const systemMessage = `TypeScript check: ${errorSummary}. Review the error details and fix type issues before proceeding.`;
    logger2.info("Validation errors found", {
      directCount: directErrors.length,
      externalCount: externalErrors.length
    });
    return { systemMessage, additionalContext: yamlOutput };
  }
  logger2.debug("No validation errors");
  return null;
}

// packages/typescript-hooks/src/codex/typescript-check.ts
var typescript_check_default = postToolUseHook({ matcher: "^apply_patch$", timeout: 6e4 }, (input, { logger: logger2 }) => {
  const typeChecks = /* @__PURE__ */ new Map();
  const results = [];
  const checkedFiles = /* @__PURE__ */ new Set();
  for (const edit of parseCodexPatch(input.tool_input, input.cwd)) {
    if (edit.deleted || checkedFiles.has(edit.filePath)) continue;
    checkedFiles.add(edit.filePath);
    const result = checkTypeScriptFile(edit.filePath, logger2, typeChecks);
    if (result) results.push(result.additionalContext);
  }
  if (!results.length) return void 0;
  return postToolUseOutput({
    systemMessage: "TypeScript check: Review the diagnostics and fix type issues before proceeding.",
    additionalContext: results.join("\n\n")
  });
});

// packages/typescript-hooks/src/codex/typescript-check-entry.ts
execute(typescript_check_default);

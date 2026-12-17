/**
 * The Tasks extension's store for `exec_command` tasks on modern
 * (2026-07-28) instances. A task is an execution seen through the
 * `ExecutionManager`: its ID is the execution ID, and its status, status
 * message and result are read from the execution record on every request,
 * so the store keeps no second copy of state.
 *
 * Not implemented yet: every method rejects. No tool returns a task until the
 * manager's task binding exists, so only a client calling `tasks/*` directly
 * reaches it.
 *
 * @summary Execution-backed TaskStore for exec_command tasks
 */

import type { DetailedTask, Task, TaskStore } from "@modelcontextprotocol/server/ext/tasks";
import type { InputSchemas } from "./contracts.js";
import type { ExecutionManager } from "./execution-manager.js";
import type { ToolResultLimits } from "./tool-result.js";

/** What the store reads executions through and renders their results with. */
export interface ExecutionTaskStoreOptions {
  /** Resolves with the execution manager once the Archil checks pass. */
  manager: () => Promise<ExecutionManager>;
  /** The `read_process` input schema, with the server's defaults, used to page a completed result. */
  readSchema: InputSchemas["read_process"];
  /** The same result bounds the tool wrapper applies. */
  limits: ToolResultLimits;
}

/** A `TaskStore` whose tasks are executions held by the `ExecutionManager`. */
export class ExecutionTaskStore implements TaskStore {
  /**
   * Bind the store to the server's execution manager and result rendering.
   *
   * @param options - The manager accessor, the `read_process` schema and the result bounds
   */
  constructor(readonly options: ExecutionTaskStoreOptions) {}

  async create(): Promise<Task> {
    throw new Error("Not Implemented");
  }

  async get(): Promise<DetailedTask | undefined> {
    throw new Error("Not Implemented");
  }

  async update(): Promise<boolean> {
    throw new Error("Not Implemented");
  }

  async cancel(): Promise<boolean> {
    throw new Error("Not Implemented");
  }
}

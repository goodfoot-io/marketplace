/**
 * The Tasks extension's store for `exec_command` tasks on modern
 * (2026-07-28) instances. A task is an execution seen through the
 * `ExecutionManager`: its ID is the execution ID, and its status, status
 * message and result are read from the execution record on every request,
 * so the store keeps no second copy of state.
 *
 * A finished task never reports `failed`: whatever the command did, its
 * result is the `read_process {until:"exit"}` page with the task's first page
 * options, rendered exactly as the tool would render it, and an error reading
 * it is an error result inside a `completed` task.
 *
 * @summary Execution-backed TaskStore for exec_command tasks
 */

import type {
  CreateTaskParams,
  DetailedTask,
  InputResponses,
  Task,
  TaskAccess,
  TaskStore,
} from "@modelcontextprotocol/server/ext/tasks";
import type { InputSchemas } from "./contracts.js";
import { DomainError } from "./errors.js";
import type { ExecutionManager, TaskView } from "./execution-manager.js";
import { renderStatusLine } from "./response-text.js";
import { type ToolResultLimits, toCallToolResult, toErrorResult } from "./tool-result.js";

/** The polling hint sent with a task while it is young, in milliseconds. */
export const TASK_POLL_INTERVAL_MS = 2000;
/** The longest polling hint, reached by a task about ten minutes old. */
export const TASK_POLL_INTERVAL_MAX_MS = 30_000;

/**
 * The polling hint for a task that has been running for `elapsedMs`: a
 * twentieth of its age in whole seconds, between 2 and 30 seconds. A short
 * command is noticed within seconds of ending, and a long one is polled about
 * twenty times over its life at most every 30 seconds, instead of hundreds.
 *
 * @param elapsedMs - Milliseconds since the task was created
 * @returns The suggested interval between `tasks/get` calls, in milliseconds
 */
export function taskPollIntervalMs(elapsedMs: number): number {
  const grown = Math.round(elapsedMs / 20 / 1000) * 1000;
  return Math.min(TASK_POLL_INTERVAL_MAX_MS, Math.max(TASK_POLL_INTERVAL_MS, grown));
}

/**
 * The one form of the read that renders a completed task's result: the end of
 * the output, as `until: "exit"` reads it, without waiting. The verdict froze
 * when the record first came to rest, and a later cleanup retry can take it
 * out of rest again; the result is the page as it stands then, never a wait
 * for the retry. It is spread after the task's page options, so nothing can
 * override it.
 */
const RESULT_READ = Object.freeze({ until: "exit", waitSeconds: 0 } as const);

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

  /**
   * Report the task `execCommandOrTask` has already bound; the store creates nothing.
   *
   * @param params - The extension's creation request; `context.executionId` names the bound execution
   * @returns The task as it stands
   * @throws {Error} When a principal is given, since a stdio server has none to check later
   * @throws {DomainError} `EXECUTION_NOT_FOUND` when no task is bound to the execution
   */
  async create(params: CreateTaskParams): Promise<Task> {
    if (params.principal !== undefined)
      throw new Error("Tasks bound to a principal are not supported: a stdio server has no principal to check.");
    const executionId = params.context?.executionId;
    if (typeof executionId !== "string") throw new Error("A task needs the execution ID it was bound to.");
    const manager = await this.options.manager();
    const view = manager.taskView(executionId);
    if (view === undefined)
      throw new DomainError("EXECUTION_NOT_FOUND", `${executionId} is not bound to a task.`, {
        context: { executionId },
      });
    return this.toTask(view, manager.taskPinWindowMs);
  }

  /**
   * Answer `tasks/get`: the task as served, with the result inlined once it has completed.
   *
   * @param taskId - The task's ID, which is its execution ID
   * @param access - The requester's principal; a stdio request has none
   * @returns The task, or undefined when it is unknown
   */
  async get(taskId: string, access?: TaskAccess): Promise<DetailedTask | undefined> {
    const manager = await this.managerFor(access);
    // An execution an earlier or other instance ran is known only to the registry, and is answered as completed.
    const view = manager?.serveTask(taskId) ?? manager?.persistedTaskView(taskId);
    if (manager === undefined || view === undefined) return undefined;
    const task = this.toTask(view, manager.taskPinWindowMs);
    if (view.status !== "completed") return { ...task, status: view.status };
    return { ...task, status: "completed", result: await this.result(manager, view) };
  }

  /**
   * Answer `tasks/update`. An exec_command task never asks for input, so there is nothing to apply.
   *
   * @param taskId - The task's ID, which is its execution ID
   * @param _inputResponses - Responses to input requests this store never makes
   * @param access - The requester's principal; a stdio request has none
   * @returns Whether the task is known
   */
  async update(taskId: string, _inputResponses: InputResponses, access?: TaskAccess): Promise<boolean> {
    const manager = await this.managerFor(access);
    return (manager?.taskView(taskId) ?? manager?.persistedTaskView(taskId)) !== undefined;
  }

  /**
   * Answer `tasks/cancel` by requesting the command's stop.
   *
   * @param taskId - The task's ID, which is its execution ID
   * @param access - The requester's principal; a stdio request has none
   * @returns Whether the task is known
   */
  async cancel(taskId: string, access?: TaskAccess): Promise<boolean> {
    const manager = await this.managerFor(access);
    if (manager === undefined) return false;
    // No stop reaches another instance's execution; the task is known, so the cancel is acknowledged.
    return manager.cancelTask(taskId) || manager.persistedTaskView(taskId) !== undefined;
  }

  /**
   * The manager a task request reads, or undefined when no task can exist for it.
   *
   * @param access - The requester's principal
   * @returns The manager; undefined for a principal (no task is ever bound to one) or while the Archil checks fail
   */
  private async managerFor(access: TaskAccess | undefined): Promise<ExecutionManager | undefined> {
    if (access?.principal !== undefined) return undefined;
    try {
      return await this.options.manager();
    } catch {
      // A failed Archil check means no execution, and so no task, exists; the tool calls report the failure.
      return undefined;
    }
  }

  /**
   * Render a completed task's result: the `read_process {until:"exit"}` page
   * with the task's first page options, as the tool would answer, read
   * without waiting ({@link RESULT_READ}), plus the run's facts that the
   * first exec_command result would have carried.
   *
   * @param manager - Manager holding the record the page is read from
   * @param view - The completed task
   * @returns The tool result; an error reading it is an error result, never a failed task
   */
  private async result(manager: ExecutionManager, view: TaskView): Promise<Record<string, unknown>> {
    const { limits, readSchema } = this.options;
    try {
      // Read at once, before anything else can evict the record just delivered.
      // A task client never sees the first exec_command result, so its result carries the run's facts.
      const page = await manager.readProcess(
        readSchema.parse({ executionId: view.executionId, ...view.page, ...RESULT_READ }),
        undefined,
        { runFacts: true },
      );
      return toCallToolResult(page, false, limits).result;
    } catch (error) {
      return toCallToolResult(toErrorResult(error), true, limits).result;
    }
  }

  /**
   * The wire form of a task, without a result.
   *
   * @param view - The task as the manager reports it
   * @param pinWindowMs - The manager's pin window, which the polling hint stays well below
   * @returns The task's common fields
   */
  private toTask(view: TaskView, pinWindowMs: number): Task {
    return {
      taskId: view.executionId,
      status: view.status,
      statusMessage: renderStatusLine(view.state),
      createdAt: new Date(view.createdAt).toISOString(),
      lastUpdatedAt: new Date(view.lastUpdatedAt).toISOString(),
      ttlMs: view.ttlMs,
      pollIntervalMs: Math.max(
        1,
        Math.min(taskPollIntervalMs(Date.now() - view.createdAt), Math.floor(pinWindowMs / 4)),
      ),
    };
  }
}

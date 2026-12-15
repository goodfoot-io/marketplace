/**
 * Live check that a dedicated sandbox is retired when its deadline passes.
 *
 * A command only gets a dedicated sandbox when its budget exceeds the
 * serverless limit (1800 seconds), so this check takes over half an hour and
 * runs outside the live suite:
 *
 *   yarn workspace @goodfoot/archil-mcp run build
 *   yarn workspace @goodfoot/archil-mcp run check:dedicated-deadline
 *
 * It needs `ARCHIL_API_KEY` and `ARCHIL_REGION`, loaded the same way as the
 * live suite. It creates a scratch disk, starts the built server, runs
 * `echo started; sleep 2400` with the shortest dedicated budget, and checks
 * that the result reports the timeout with confirmed cleanup and that no
 * labelled sandbox remains. The disk and any sandbox it owns are removed at
 * the end, also on failure.
 *
 * @summary Live check, too long for the test suite, that a dedicated sandbox is retired at its deadline
 */

import type { Disk } from "disk";
import { DEFAULT_LIMITS } from "../src/config.js";
import {
  archilClient,
  createDisk,
  EXECUTION_LABEL,
  LiveServer,
  liveSandboxes,
  loadCredentials,
  OWNER_LABEL,
  sleep,
  teardown,
} from "../tests/live/harness.js";

/** The shortest budget that still gets a dedicated sandbox. */
const BUDGET_SECONDS = DEFAULT_LIMITS.serverlessMaxSeconds + 1;

/**
 * Throw with `message` unless `condition` holds.
 *
 * @param condition - The checked fact
 * @param message - What went wrong
 * @throws {Error} When the condition is false
 */
function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

const credentials = loadCredentials();
const archil = archilClient(credentials);
const owners: string[] = [];
let disk: Disk | undefined;
let server: LiveServer | undefined;
let failed = false;
const started = Date.now();
const elapsed = (): string => `${((Date.now() - started) / 1000).toFixed(0)}s`;

try {
  disk = await createDisk(archil, "deadline");
  server = await LiveServer.start(credentials, disk.id);
  owners.push(server.ownerId);
  const owner = server.ownerId;
  const execution = await server.call("exec_command", {
    command: "echo started; sleep 2400",
    timeoutSeconds: BUDGET_SECONDS,
  });
  const executionId = String(execution.executionId);
  const labels = { [OWNER_LABEL]: owner, [EXECUTION_LABEL]: executionId };
  let sandboxSeen = false;
  for (let attempt = 0; attempt < 180 && !sandboxSeen; attempt++) {
    sandboxSeen = (await liveSandboxes(archil, labels)).length > 0;
    if (!sandboxSeen) await sleep(500);
  }
  check(sandboxSeen, `no dedicated sandbox appeared for ${executionId}`);
  console.log(`${elapsed()} ${executionId} runs in a dedicated sandbox with a ${BUDGET_SECONDS}-second budget`);

  const { last, output } = await server.complete(execution, (BUDGET_SECONDS + 180) * 1000);
  console.log(`${elapsed()} ended: status=${String(last.status)} stopReason=${String(last.stopReason)}`);
  check(output === "started\n", `unexpected output ${JSON.stringify(output)}`);
  check(last.timeoutReached === true, "timeoutReached is not true");
  check(last.stopReason === "timeout", `stopReason is ${String(last.stopReason)}, not timeout`);
  const cleanup = last.cleanup as { status?: unknown } | undefined;
  check(cleanup?.status === "confirmed", `cleanup is ${JSON.stringify(cleanup)}, not confirmed`);
  check((await liveSandboxes(archil, labels)).length === 0, "the dedicated sandbox still exists");
  console.log(`${elapsed()} PASS: the sandbox was retired at its deadline and cleanup is confirmed`);
} catch (error) {
  failed = true;
  console.error(`${elapsed()} FAIL: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await server?.close();
  await teardown(archil, owners, disk);
}
process.exitCode = failed ? 1 : 0;

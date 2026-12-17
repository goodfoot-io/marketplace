/**
 * One-off capture of the golden legacy transcript from HEAD 724d9b1's own
 * composition under SDK 2.4.0. Run it with
 * `yarn workspace @goodfoot/archil-mcp exec tsx tests/support/capture-legacy-session.ts`.
 * It is deleted when the server moves to `serveStdio`, so the 2.4.0 baseline
 * can never be overwritten.
 *
 * @summary Write the golden 2.4.0 legacy-session transcript fixture
 */

import { writeFileSync } from "node:fs";
import { LEGACY_TRANSCRIPT_PATH, normalizeNoise, runLegacySession, startHeadSession } from "./legacy-session.js";

const session = await startHeadSession();
try {
  const lines = normalizeNoise(await runLegacySession(session.io));
  writeFileSync(LEGACY_TRANSCRIPT_PATH, `${lines.join("\n")}\n`);
  process.stdout.write(`wrote ${lines.length} lines to ${LEGACY_TRANSCRIPT_PATH}\n`);
} finally {
  await session.close();
}

/**
 * The contract version: a short hash over the tool contract that `tools/list`
 * publishes (names, descriptions and input schemas), so a session can tell
 * which contract it holds. It is derived rather than declared, so it changes
 * exactly when a name, parameter or description changes and needs no bump.
 *
 * @summary Derived contract version over tool names, descriptions and input schemas
 */

import { createHash } from "node:crypto";
import { z } from "zod";
import { buildInputSchemas, type StartupDefaults, TOOL_DESCRIPTIONS, TOOL_NAMES } from "./contracts.js";

/** The published parts of the tool contract that the version covers. */
export interface ToolContract {
  names: readonly string[];
  descriptions: Readonly<Record<string, string>>;
  schemas: Readonly<Record<string, unknown>>;
}

/**
 * Fixed defaults for the hashed schemas, so operator settings baked into
 * parameter defaults and descriptions do not change the version.
 */
const CONTRACT_DEFAULTS: StartupDefaults = { vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 300 };

/**
 * Serialize a JSON value with object keys sorted at every level.
 *
 * @param value - JSON-compatible value
 * @returns Canonical JSON text
 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Hash a tool contract.
 *
 * @param contract - Tool names, descriptions and input JSON Schemas
 * @returns The first 8 hex digits of the SHA-256 of the contract's canonical JSON
 */
export function hashContract(contract: ToolContract): string {
  return createHash("sha256").update(canonicalJson(contract)).digest("hex").slice(0, 8);
}

let memo: string | undefined;

/**
 * The version of the contract this server publishes, computed on first use.
 *
 * @returns 8 hex digits identifying the tool names, descriptions and input schemas
 */
export function contractVersion(): string {
  if (memo === undefined) {
    const inputSchemas = buildInputSchemas(CONTRACT_DEFAULTS);
    memo = hashContract({
      names: TOOL_NAMES,
      descriptions: TOOL_DESCRIPTIONS,
      schemas: Object.fromEntries(
        TOOL_NAMES.map((name) => [name, z.toJSONSchema(inputSchemas[name], { io: "input" })]),
      ),
    });
  }
  return memo;
}

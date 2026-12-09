/**
 * The package version, read from the manifest. It lives apart from server.ts
 * so the CLI commands can print it without loading the MCP server SDK.
 *
 * @summary Package version constant shared by the MCP server and the CLI commands
 */

import manifest from "../package.json" with { type: "json" };

/** The manifest is the single version surface; initialize cannot advertise another number. */
export const SERVER_VERSION: string = manifest.version;
